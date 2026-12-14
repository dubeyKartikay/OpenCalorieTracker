import * as DocumentPicker from 'expo-document-picker';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useAction, usePacksManager } from '../../../app/AppRuntimeContext';
import type { AppPreferences } from '../../../app/controller';
import {
  classifyRemotePackStatus,
  filterRemotePacks,
  formatByteSize,
  getPackCatalogUrlError,
  isPackHttpsRequiredError,
  normalizeCatalogUrl,
  type PackDownloadProgress,
  type RemotePackCatalog,
  type RemotePackEntry,
} from '../../../catalog';
import { includedInAllFoods, packDisplayName, presentCatalog } from '../../../catalog/packPresentation';
import { deviceCountry, deviceRegion } from '../onboarding/packSuggestions';
import { hapticSelection, hapticSuccess } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { ErrorMessage } from '../primitives';
import {
  computePackBarRatio,
  computePackLadderStats,
  formatCompactCount,
  hostLabel,
} from './settingsMath';
import { BarePill, DimLabel, FlatRow, Hairline, HardwareSwitch, NudgeButton } from './shared';

export interface PacksSectionProps {
  preferences: AppPreferences | undefined;
}

const RANK_COLORS = [colors.accent, colors.mint, colors.lavender] as const;

type CatalogFilter = 'all' | 'recommended' | 'regional' | 'restaurants';

/** Packs (Food Databases) instrument: Search Priority Ladder + opt-in remote catalog + local import. */
export function PacksSection({ preferences }: PacksSectionProps) {
  const { runtime, value: packs, error } = usePacksManager();
  const action = useAction();

  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [expandedLicenseId, setExpandedLicenseId] = useState<string | null>(null);

  const [catalogState, setCatalogState] = useState<{ url: string; data: RemotePackCatalog } | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>('all');
  const [catalogQuery, setCatalogQuery] = useState('');

  const [sourceOpen, setSourceOpen] = useState(false);
  const activeCatalogUrl = preferences?.packCatalogUrl ?? runtime.remotePacks.defaultCatalogUrl;
  const activeCatalogUrlError = useMemo(() => getPackCatalogUrlError(activeCatalogUrl), [activeCatalogUrl]);
  const [lastCatalogUrl, setLastCatalogUrl] = useState(activeCatalogUrl);
  const [sourceDraft, setSourceDraft] = useState<string | null>(null);
  const [sourceMessage, setSourceMessage] = useState<string | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);

  if (activeCatalogUrl !== lastCatalogUrl) {
    setLastCatalogUrl(activeCatalogUrl);
    setDownloadError(null);
    setCatalogLoading(false);
    setCatalogError(null);
    setCatalogState(prev => (prev && prev.url === activeCatalogUrl ? prev : null));
    setSourceDraft(null);
    setSourceError(null);
  }

  const [downloadProgress, setDownloadProgress] = useState<PackDownloadProgress | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogFetchIdRef = useRef(0);

  useEffect(
    () => () => {
      downloadAbortRef.current?.abort();
      catalogAbortRef.current?.abort();
    },
    [],
  );

  // Abort active pack downloads/catalog fetches immediately if Wipe or Replace fires on the Data tab.
  useEffect(
    () =>
      runtime.controller.subscribeDataReset(() => {
        downloadAbortRef.current?.abort();
        catalogAbortRef.current?.abort();
        catalogAbortRef.current = null;
        catalogFetchIdRef.current += 1;
        setCatalogState(null);
        setCatalogLoading(false);
        setCatalogError(null);
        setDownloadError(null);
        setSourceDraft(null);
        setSourceMessage(null);
        setSourceError(null);
      }),
    [runtime.controller],
  );

  // Abort any in-flight catalog request whenever the effective source URL changes.
  useEffect(() => {
    catalogAbortRef.current?.abort();
    catalogAbortRef.current = null;
    catalogFetchIdRef.current += 1;
    downloadAbortRef.current?.abort();
  }, [activeCatalogUrl]);

  const reorder = async (index: number, direction: -1 | 1) => {
    const current = packs?.[index];
    const next = packs?.[index + direction];
    if (!current || !next) return;
    const ordered = [...(packs ?? [])];
    ordered[index] = next;
    ordered[index + direction] = current;
    for (const [position, pack] of ordered.entries()) {
      if (pack.mounted) {
        await runtime.controller.setPackPriority(pack.pack_id, (position + 1) * 100);
      }
    }
  };

  const loadCatalog = useCallback(
    async (url = activeCatalogUrl) => {
      if (downloadAbortRef.current) return;
      catalogAbortRef.current?.abort();
      const abort = new AbortController();
      catalogAbortRef.current = abort;
      const fetchId = ++catalogFetchIdRef.current;
      setCatalogLoading(true);
      setCatalogError(null);
      setDownloadError(null);
      setSourceError(null);
      try {
        const next = await runtime.remotePacks.fetchCatalog(url, abort.signal);
        if (catalogFetchIdRef.current !== fetchId || abort.signal.aborted) return;
        setCatalogState({ url, data: next });
      } catch (err) {
        if (catalogFetchIdRef.current !== fetchId || abort.signal.aborted) return;
        setCatalogError(
          isPackHttpsRequiredError(err)
            ? `${err.message} Update the source to an https:// URL or reset to default.`
            : 'Couldn’t load food packs. Check your connection or catalog address and try again.',
        );
      } finally {
        if (catalogFetchIdRef.current === fetchId) {
          setCatalogLoading(false);
          if (catalogAbortRef.current === abort) catalogAbortRef.current = null;
        }
      }
    },
    [activeCatalogUrl, runtime.remotePacks],
  );

  const startDownload = async (entry: RemotePackEntry) => {
    if (downloadAbortRef.current || catalogAbortRef.current
      || catalogState?.url !== activeCatalogUrl || entry.schema_version !== 2) return;
    const downloadSourceUrl = catalogState.url;
    const abort = new AbortController();
    downloadAbortRef.current = abort;
    setCatalogError(null);
    setDownloadError(null);
    setDownloadProgress({
      packId: entry.pack_id,
      phase: 'downloading',
      bytesWritten: 0,
      totalBytes: entry.size_bytes,
      mirrorIndex: 0,
      mirrorCount: entry.urls.length,
    });
    try {
      await runtime.remotePacks.downloadAndInstallPack(entry, downloadSourceUrl, {
        signal: abort.signal,
        onProgress: progress => setDownloadProgress(progress),
      });
      hapticSuccess();
    } catch (err) {
      if (!abort.signal.aborted) {
        setDownloadError(
          isPackHttpsRequiredError(err)
            ? err.message
            : `Couldn’t install ${entry.name}. Check your connection and available storage, then try again.`,
        );
      }
    } finally {
      if (downloadAbortRef.current === abort) downloadAbortRef.current = null;
      setDownloadProgress(null);
    }
  };

  const ladderStats = useMemo(() => computePackLadderStats(packs ?? []), [packs]);
  const catalog = catalogState && catalogState.url === activeCatalogUrl ? catalogState.data : null;
  const visibleRemotePacks = useMemo(
    () => {
      if (!catalog) return [];
      const entries = presentCatalog(catalog, deviceCountry(deviceRegion()));
      // A search within Recommended must respect the same region as setup.
      return filterRemotePacks(catalogFilter === 'recommended' ? entries.filter(entry => entry.recommended) : entries,
        { query: catalogQuery, filter: catalogFilter });
    },
    [catalog, catalogFilter, catalogQuery],
  );
  const busy = action.busy || !!downloadProgress;

  return (
    <View>
      {/* Installed Priority Ladder */}
      <View style={styles.headerRow}>
        <DimLabel>INSTALLED</DimLabel>
        <Text style={styles.microTabular}>
          {`${formatCompactCount(ladderStats.totalFoods)} · ${ladderStats.activeCount} active`}
        </Text>
      </View>

      {runtime.notices.map(notice => (
        <ErrorMessage key={notice} message={notice} />
      ))}

      {packs?.length === 0 ? (
        <Text style={styles.emptyNote}>None installed</Text>
      ) : null}

      <View style={styles.ladderList}>
        {packs?.map((pack, index) => {
          const name = packDisplayName(pack.meta);
          const rankColor = RANK_COLORS[index % RANK_COLORS.length]!;
          const active = pack.enabled && pack.mounted;
          const barRatio = computePackBarRatio(pack.foodCount, ladderStats.maxFoods);
          const licenseOpen = expandedLicenseId === pack.pack_id;
          const confirmingRemove = confirmRemoveId === pack.pack_id;

          return (
            <View
              key={pack.pack_id}
              style={[
                styles.packBlock,
                index === packs.length - 1 && styles.packBlockLast,
                !active && styles.packDimmed,
              ]}
            >
              {/* Top line: rank number + name + reorder + hardware switch */}
              <View style={styles.packTopRow}>
                <View style={styles.packTitleRow}>
                  <Text style={[styles.rankNum, { color: active ? rankColor : colors.muted }]}>
                    {String(index + 1).padStart(2, '0')}
                  </Text>
                  <Text style={styles.packName}>
                    {name}
                  </Text>
                </View>

                <View style={styles.packControls}>
                  <NudgeButton
                    icon="arrowUp"
                    accessibilityLabel={`Move ${name} higher`}
                    disabled={busy || index === 0 || !pack.mounted || !packs[index - 1]?.mounted}
                    onPress={() => void action.run(() => reorder(index, -1))}
                  />
                  <NudgeButton
                    icon="arrowDown"
                    accessibilityLabel={`Move ${name} lower`}
                    disabled={busy || index === packs.length - 1 || !pack.mounted || !packs[index + 1]?.mounted}
                    onPress={() => void action.run(() => reorder(index, 1))}
                  />
                  <HardwareSwitch
                    value={active}
                    disabled={busy || !pack.mounted}
                    accessibilityLabel={`Use ${name} in search`}
                    onValueChange={enabled =>
                      void action.run(() => runtime.controller.setPackEnabled(pack.pack_id, enabled))
                    }
                  />
                </View>
              </View>

              {/* Proportional horizontal food-count bar */}
              <View style={styles.barRow}>
                <View style={styles.barTrack}>
                  <View
                    style={[
                      styles.barFill,
                      {
                        width: `${Math.round(barRatio * 100)}%`,
                        backgroundColor: active ? rankColor : colors.border,
                      },
                    ]}
                  />
                </View>
                <Text style={styles.barMeta}>
                  {pack.foodCount != null ? pack.foodCount.toLocaleString() : '—'} · v{pack.meta.version}
                </Text>
              </View>

              {/* Compact license tag + inline two-step remove */}
              <View style={styles.packMetaRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Sources and licenses for ${name}`}
                  accessibilityState={{ expanded: licenseOpen }}
                  onPress={() => {
                    hapticSelection();
                    setExpandedLicenseId(prev => (prev === pack.pack_id ? null : pack.pack_id));
                  }}
                  style={({ pressed }) => [styles.licenseTag, pressed && styles.pressed]}
                >
                  <Text numberOfLines={1} style={styles.licenseText}>
                    Sources and licenses
                  </Text>
                </Pressable>

                <View style={styles.removeGroup}>
                  {confirmingRemove ? (
                    <>
                      <BarePill
                        label="Confirm remove"
                        compact
                        danger
                        disabled={busy}
                        onPress={() =>
                          void action.run(async () => {
                            await runtime.uninstallPack(pack.pack_id);
                            setConfirmRemoveId(null);
                          })
                        }
                      />
                      <BarePill
                        label="Cancel"
                        compact
                        disabled={busy}
                        onPress={() => setConfirmRemoveId(null)}
                      />
                    </>
                  ) : (
                    <NudgeButton
                      icon="trash"
                      color={colors.muted}
                      accessibilityLabel={`Remove ${name}`}
                      disabled={busy}
                      onPress={() => setConfirmRemoveId(pack.pack_id)}
                    />
                  )}
                </View>
              </View>

              {licenseOpen ? (
                <Text selectable style={styles.attribution}>
                  {pack.meta.license === 'NOASSERTION' ? 'License unavailable' : pack.meta.license}{'\n'}
                  {pack.meta.attribution_text}
                  {pack.meta.attribution_url ? ` · ${pack.meta.attribution_url}` : ''}
                </Text>
              ) : null}

              {!pack.mounted ? (
                <Text style={[styles.microText, { color: colors.warning, opacity: 1 }]}>
                  File unavailable. Download or import this pack again.
                </Text>
              ) : null}
            </View>
          );
        })}
      </View>

      <ErrorMessage message={action.error ?? error} />

      <Hairline marginVertical={16} />

      {/* Remote Catalog (strictly opt-in, never auto-fetched) */}
      <View style={styles.headerRow}>
        <DimLabel>CATALOG</DimLabel>
        <Text numberOfLines={1} style={styles.microTabular}>
          {hostLabel(activeCatalogUrl)}
        </Text>
      </View>

      <View style={styles.catalogActions}>
        <BarePill
          label={
            catalogLoading
              ? 'Loading…'
              : catalog
                ? 'Refresh'
                : 'Browse packs'
          }
          icon="download"
          filled={!catalog}
          selected={!catalog}
          disabled={catalogLoading || !!downloadProgress}
          onPress={() => void loadCatalog()}
        />
        <BarePill
          label={sourceOpen ? 'Hide' : 'Source'}
          selected={sourceOpen}
          disabled={busy}
          onPress={() =>
            setSourceOpen(open => {
              if (open) {
                setSourceDraft(null);
                setSourceError(null);
                setSourceMessage(null);
              }
              return !open;
            })
          }
        />
      </View>

      {/* Custom Manifest Source Drawer */}
      {sourceOpen ? (
        <View style={styles.sourceDrawer}>
          <TextInput
            accessibilityLabel="Custom catalog address"
            value={sourceDraft ?? activeCatalogUrl}
            onChangeText={value => {
              setSourceDraft(value);
              setSourceMessage(null);
              setSourceError(null);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="https://…/packs-catalog.v1.json"
            placeholderTextColor={colors.muted}
            style={styles.lineInput}
          />
          <View style={styles.inlinePills}>
            <BarePill
              label="Save source"
              selected
              compact
              disabled={busy}
              onPress={() =>
                void action.run(async () => {
                  setSourceMessage(null);
                  setSourceError(null);
                  let normalized: string;
                  try {
                    normalized = normalizeCatalogUrl(sourceDraft ?? activeCatalogUrl);
                  } catch (err) {
                    setSourceError(err instanceof Error ? err.message : 'Enter a valid https:// pack catalog URL');
                    return;
                  }
                  await runtime.controller.updatePreferences({
                    packCatalogUrl: normalized === runtime.remotePacks.defaultCatalogUrl ? null : normalized,
                  });
                  catalogAbortRef.current?.abort();
                  catalogAbortRef.current = null;
                  catalogFetchIdRef.current += 1;
                  setCatalogLoading(false);
                  setSourceDraft(null);
                  setCatalogState(null);
                  setCatalogError(null);
                  setDownloadError(null);
                  setSourceMessage('Catalog source saved.');
                })
              }
            />
            <BarePill
              label="Reset default"
              compact
              disabled={busy || !preferences?.packCatalogUrl}
              onPress={() =>
                void action.run(async () => {
                  await runtime.controller.updatePreferences({ packCatalogUrl: null });
                  catalogAbortRef.current?.abort();
                  catalogAbortRef.current = null;
                  catalogFetchIdRef.current += 1;
                  setCatalogLoading(false);
                  setSourceDraft(null);
                  setCatalogState(null);
                  setCatalogError(null);
                  setDownloadError(null);
                  setSourceError(null);
                  setSourceMessage('Reset to default catalog.');
                })
              }
            />
          </View>
          {sourceMessage ? <Text style={styles.microText}>{sourceMessage}</Text> : null}
        </View>
      ) : null}

      <ErrorMessage
        message={
          sourceError
          ?? catalogError
          ?? downloadError
          ?? (activeCatalogUrlError
            ? `${activeCatalogUrlError} Update the source to an https:// URL or reset to default.`
            : null)
        }
      />

      {/* Loaded Catalog Filters + Search + Rows */}
      {catalog ? (
        <View style={styles.catalogBody}>
          <View style={styles.filterRow}>
            {(
              [
                ['all', `All (${catalog.packs.length})`],
                ['recommended', 'Recommended'],
                ['regional', 'Cuisines'],
                ['restaurants', 'Restaurants'],
              ] as const
            ).map(([key, label]) => (
              <BarePill
                key={key}
                label={label}
                compact
                selected={catalogFilter === key}
                disabled={!!downloadProgress}
                onPress={() => setCatalogFilter(key)}
              />
            ))}
          </View>

          <TextInput
            accessibilityLabel="Filter downloadable packs"
            placeholder="Search by country or cuisine"
            placeholderTextColor={colors.muted}
            value={catalogQuery}
            editable={!downloadProgress}
            onChangeText={setCatalogQuery}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.lineInput}
          />

          {visibleRemotePacks.length === 0 ? (
            <Text style={styles.emptyNote}>No packs match that filter.</Text>
          ) : null}

          {visibleRemotePacks.map((entry, idx) => {
            const status = classifyRemotePackStatus(entry, packs ?? []);
            const activeDl = downloadProgress?.packId === entry.pack_id ? downloadProgress : null;
            const included = status !== 'installed' && includedInAllFoods(catalog, entry, packs ?? []);
            const pct =
              activeDl && activeDl.totalBytes > 0
                ? Math.min(100, Math.round((activeDl.bytesWritten / activeDl.totalBytes) * 100))
                : null;
            const dlLabel =
              status === 'update_available'
                ? 'Update'
                : status === 'missing_file'
                  ? 'Download again'
                  : 'Download';

            return (
              <FlatRow
                key={entry.pack_id}
                last={idx === visibleRemotePacks.length - 1}
                style={styles.catalogRow}
              >
                <View style={styles.catalogRowTop}>
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={styles.catalogName}>
                      {entry.name}
                    </Text>
                    <Text style={styles.microTabular}>
                      {entry.food_count.toLocaleString()} foods · {formatByteSize(entry.size_bytes)}
                    </Text>
                  </View>

                  {activeDl ? (
                    <Text style={styles.dlPct}>
                      {activeDl.phase === 'downloading'
                        ? pct != null
                          ? `${pct}%`
                          : '…'
                        : activeDl.phase === 'verifying'
                          ? 'Checking…'
                          : 'Installing…'}
                    </Text>
                  ) : entry.schema_version !== 2 ? (
                    <Text style={styles.microText}>Incompatible pack</Text>
                  ) : status === 'installed' ? (
                    <Text style={styles.installedTag}>Installed</Text>
                  ) : (
                    <BarePill
                      label={dlLabel}
                      accessibilityLabel={`${dlLabel} ${entry.name}`}
                      icon="download"
                      compact
                      disabled={busy || catalogLoading}
                      onPress={() => void startDownload(entry)}
                    />
                  )}
                </View>

                {included && (
                  <Text style={styles.installedTag}>Included in All foods. Download separately to use this pack on its own.</Text>
                )}
                {entry.description ? (
                  <Text style={styles.microText}>
                    {entry.description}
                  </Text>
                ) : null}

                {activeDl ? (
                  <View style={styles.dlProgressWrap}>
                    <View style={styles.barTrack}>
                      <View
                        style={[
                          styles.barFill,
                          {
                            width: `${activeDl.phase === 'downloading' ? (pct ?? 8) : 100}%`,
                            backgroundColor: colors.accent,
                          },
                        ]}
                      />
                    </View>
                    <View style={styles.headerRow}>
                      <Text style={styles.microTabular}>
                        {activeDl.phase === 'downloading'
                          ? `${formatByteSize(activeDl.bytesWritten)} / ${formatByteSize(activeDl.totalBytes)}`
                          : activeDl.phase === 'verifying'
                            ? 'Checking download…'
                            : 'Installing…'}
                      </Text>
                      {activeDl.phase === 'downloading' && (
                        <BarePill
                          label="Cancel"
                          accessibilityLabel={`Cancel download of ${entry.name}`}
                          compact
                          onPress={() => downloadAbortRef.current?.abort()}
                        />
                      )}
                    </View>
                  </View>
                ) : null}
              </FlatRow>
            );
          })}
        </View>
      ) : null}

      <Hairline marginVertical={16} />

      {/* Local Import Strip */}
      <View style={styles.localImportRow}>
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() =>
            void action.run(async () => {
              const picked = await DocumentPicker.getDocumentAsync({
                type: '*/*',
                copyToCacheDirectory: true,
              });
              if (!picked.canceled && picked.assets[0]) {
                await runtime.importPackFromFile(picked.assets[0].uri);
                hapticSuccess();
              }
            })
          }
          style={({ pressed }) => [styles.localImportBtn, busy && styles.disabled, pressed && styles.pressed]}
        >
          <Text style={styles.localImportAccent}>+ Import file</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() =>
            void action.run(async () => {
              await runtime.importSampleCustomPack();
              hapticSuccess();
            })
          }
          style={({ pressed }) => [styles.localImportBtn, busy && styles.disabled, pressed && styles.pressed]}
        >
          <Text style={styles.localImportQuiet}>Sample pack</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  emptyNote: {
    ...fontFace('medium'),
    fontSize: 13.5,
    lineHeight: 20,
    color: colors.muted,
    opacity: 0.82,
    paddingVertical: 8,
  },
  ladderList: {
    gap: 2,
  },
  packBlock: {
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
    gap: 7,
  },
  packBlockLast: {
    borderBottomWidth: 0,
  },
  packDimmed: {
    opacity: 0.45,
  },
  packTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  packTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  rankNum: {
    ...fontFace('extrabold'),
    ...tabularNums,
    fontSize: 13,
  },
  packName: {
    ...fontFace('bold'),
    fontSize: 15,
    color: colors.ink,
    flexShrink: 1,
  },
  packControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  barRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  barTrack: {
    flex: 1,
    height: 6,
    borderRadius: radius.full,
    backgroundColor: colors.track,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: radius.full,
  },
  barMeta: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: 12.5,
    color: colors.muted,
    opacity: 0.8,
    textAlign: 'right',
  },
  packMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  licenseTag: {
    borderWidth: 1,
    borderColor: colors.hairline,
    borderRadius: radius.full,
    minHeight: 32,
    paddingHorizontal: 11,
    justifyContent: 'center',
    flexShrink: 1,
    maxWidth: '100%',
  },
  licenseText: {
    ...fontFace('semibold'),
    fontSize: 12,
    color: colors.muted,
  },
  removeGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  attribution: {
    ...fontFace('medium'),
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.muted,
    opacity: 0.82,
    paddingTop: 2,
  },
  catalogActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  sourceDrawer: {
    paddingVertical: 10,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
    gap: 10,
    marginBottom: 8,
  },
  inlinePills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  lineInput: {
    ...fontFace('medium'),
    fontSize: 14.5,
    color: colors.ink,
    minHeight: 44,
    paddingHorizontal: 2,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: 'transparent',
  },
  catalogBody: {
    marginTop: 6,
    gap: 8,
  },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  catalogRow: {
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 6,
    paddingVertical: 10,
  },
  catalogRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  catalogName: {
    ...fontFace('bold'),
    fontSize: 15,
    color: colors.ink,
  },
  dlPct: {
    ...fontFace('extrabold'),
    ...tabularNums,
    fontSize: 13.5,
    color: colors.accent,
  },
  installedTag: {
    ...fontFace('semibold'),
    fontSize: 12.5,
    color: colors.success,
  },
  dlProgressWrap: {
    gap: 6,
    marginTop: 2,
  },
  localImportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    flexWrap: 'wrap',
  },
  localImportBtn: {
    minHeight: 44,
    justifyContent: 'center',
  },
  localImportAccent: {
    ...fontFace('semibold'),
    fontSize: 14,
    color: colors.accent,
  },
  localImportQuiet: {
    ...fontFace('semibold'),
    fontSize: 14,
    color: colors.muted,
    opacity: 0.82,
  },
  microText: {
    ...fontFace('medium'),
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.muted,
    opacity: 0.8,
  },
  microTabular: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.muted,
    opacity: 0.8,
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.7,
  },
});
