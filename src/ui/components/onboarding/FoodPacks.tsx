import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import { usePacksManager, type useAction } from '../../../app/AppRuntimeContext';
import {
  formatByteSize,
  isPackHttpsRequiredError,
  type PackDownloadProgress,
  type RemotePackCatalog,
  type RemotePackEntry,
} from '../../../catalog/remotePacks';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, SCREEN_GUTTER, tabularNums } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { ErrorMessage } from '../primitives';
import { ConsolePrimaryButton } from '../settings/shared';
import { presentCatalog, includedInAllFoods } from '../../../catalog/packPresentation';
import { deviceCountry, deviceRegion, packAction, suggestPacks } from './packSuggestions';

const actionLabels = {
  download: 'Download and continue',
  update: 'Update and continue',
  enable: 'Enable and continue',
  start: 'Start tracking',
};

function PackMark({ world, color }: { world: boolean; color: string }) {
  return (
    <Svg width={40} height={40} viewBox="0 0 40 40" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round">
      {world ? <>
        <Circle cx={20} cy={20} r={16} />
        <Path d="M4 20h32M20 4c-10 8-10 24 0 32 10-8 10-24 0-32ZM8 10q12 7 24 0M8 30q12-7 24 0" />
      </> : <>
        <Path d="M20 31S9 20 9 14a11 11 0 0 1 22 0c0 6-11 17-11 17ZM11 27c-13 3-7 10 9 10s22-7 9-10" />
        <Circle cx={20} cy={14} r={4} />
      </>}
    </Svg>
  );
}

interface Props {
  catalogUrl: string | null | undefined;
  action: ReturnType<typeof useAction>;
  finish: () => Promise<void>;
}

export function FoodPacks(props: Props) {
  // Retry both the local inventory and the remote list, including after a failed local read.
  const [attempt, setAttempt] = useState(0);
  return <PackPicker key={`${props.catalogUrl ?? ''}:${attempt}`} {...props} retry={() => setAttempt(previous => previous + 1)} />;
}

function PackPicker({ catalogUrl, action, finish, retry }: Props & { retry: () => void }) {
  const { runtime, value: installed, error: installedError, loading } = usePacksManager();
  const { remotePacks, controller } = runtime;
  const url = catalogUrl ?? remotePacks.defaultCatalogUrl;
  const [catalog, setCatalog] = useState<RemotePackCatalog | null | undefined>();
  const region = useMemo(() => deviceRegion(), []);
  const packs = useMemo(() => catalog ? presentCatalog(catalog, deviceCountry(region)) : catalog === null ? [] : null, [catalog, region]);
  const [choice, setChoice] = useState<string | null>(null);
  const [regionId, setRegionId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [progress, setProgress] = useState<PackDownloadProgress | null>(null);
  const [failed, setFailed] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const download = useRef<AbortController | null>(null);

  // Only mounted after the user explicitly chooses to browse food packs.
  useEffect(() => {
    const request = new AbortController();
    remotePacks.fetchCatalog(url, request.signal).then(catalog => {
      if (!request.signal.aborted) {
        setCatalogError(null);
        setCatalog(catalog);
      }
    }).catch(err => {
      if (!request.signal.aborted) {
        setCatalogError(isPackHttpsRequiredError(err) ? err.message : null);
        setCatalog(null);
      }
    });
    const cancel = () => {
      request.abort();
      download.current?.abort();
    };
    const unsubscribe = controller.subscribeDataReset(() => {
      cancel();
      setCatalog(null);
      setCatalogError(null);
      setDownloadError(null);
    });
    return () => { cancel(); unsubscribe(); };
  }, [controller, remotePacks, url]);

  const { global, local, cuisines, recommended } = useMemo(
    () => suggestPacks(packs ?? [], region), [packs, region],
  );
  const available = [global, ...cuisines].filter((pack): pack is RemotePackEntry => !!pack);
  const current = available.find(pack => installed?.some(item => item.pack_id === pack.pack_id && item.mounted && item.enabled));
  const selected = installedError ? undefined : available.find(pack => pack.pack_id === choice) ?? current ?? recommended;
  const regional = cuisines.find(pack => pack.pack_id === regionId)
    ?? (current && current !== global ? current : local ?? (!global ? recommended : undefined));
  const visible = [regional, global].filter((pack): pack is RemotePackEntry => !!pack);
  const others = cuisines.filter(pack => pack !== regional);
  const covered = (pack: RemotePackEntry) => !!catalog && includedInAllFoods(catalog, pack, installed ?? []);
  const next = selected && installed && (covered(selected) ? 'start' : packAction(selected, installed));
  const sizeLabel = (pack: RemotePackEntry) => {
    if (covered(pack)) return 'Included';
    const status = packAction(pack, installed ?? []);
    if (status === 'start' || status === 'enable') return 'Installed';
    return formatByteSize(pack.size_bytes);
  };
  const choose = (pack: RemotePackEntry) => {
    hapticSelection();
    setChoice(pack.pack_id);
    if (pack !== global) setRegionId(pack.pack_id);
    if (expanded) scroll.current?.scrollTo({ y: 0, animated: true });
    setFailed(false);
    setDownloadError(null);
    setExpanded(false);
  };

  const start = () => void action.run(async () => {
    if (!selected || !next || loading || download.current) return;
    setFailed(false);
    setDownloadError(null);
    if (next === 'download' || next === 'update') {
      const abort = new AbortController();
      download.current = abort;
      try {
        await remotePacks.downloadAndInstallPack(selected, url, { signal: abort.signal, onProgress: setProgress });
        if (abort.signal.aborted) return;
      } catch (err) {
        if (!abort.signal.aborted) {
          setFailed(true);
          setDownloadError(isPackHttpsRequiredError(err) ? err.message : null);
        }
        return;
      } finally {
        download.current = null;
        setProgress(null);
      }
    }
    if (next !== 'start' && installed?.some(pack => pack.pack_id === selected.pack_id && !pack.enabled)) {
      await controller.setPackEnabled(selected.pack_id, true);
    }
    await finish();
  });

  const percent = progress ? Math.min(100, Math.round(100 * progress.bytesWritten / progress.totalBytes)) : 0;
  const label = progress?.phase === 'downloading' ? `Downloading · ${percent}%`
    : progress?.phase === 'verifying' ? 'Checking download…'
    : progress?.phase === 'installing' ? 'Installing…'
    : action.busy ? 'Starting…'
    : failed ? 'Try download again' : next ? actionLabels[next] : 'Checking packs…';

  return <>
    <ScrollView ref={scroll} contentContainerStyle={styles.content} pointerEvents={action.busy ? 'none' : 'auto'}>
      <Text style={styles.intro}>Choose a food pack to search offline. You can add more in Settings.</Text>
      {!installedError && (!packs || !installed) ? <View style={styles.status}>
        <ActivityIndicator color={colors.accent} />
        <Text accessibilityLiveRegion="polite" style={styles.note}>Finding food packs…</Text>
      </View> : !selected ? <View style={styles.status}>
        <DoopIcon name="database" size={32} color={colors.muted} />
        <Text style={styles.name}>{catalogError ? 'HTTPS required for food packs' : 'Food packs unavailable'}</Text>
        <Text style={styles.note}>
          {catalogError
            ? `${catalogError} Update your catalog source in Settings or skip for now.`
            : 'Try again or start tracking and download a pack later.'}
        </Text>
      </View> : <>
        <View accessibilityRole="radiogroup" accessibilityLabel="Food pack" style={styles.options}>
          {visible.map(pack => {
            const world = pack === global;
            const checked = selected === pack;
            const name = pack.name;
            const summary = pack.description ?? 'Search these foods offline.';
            const hint = covered(pack) ? 'Included in All foods'
              : pack === local ? 'Suggested for your region' : pack === recommended ? 'Recommended' : '';
            const details = `${pack.food_count.toLocaleString()} foods${covered(pack) ? '' : '  ·  ' + sizeLabel(pack)}`;
            return (
              <Pressable key={pack.pack_id} accessibilityRole="radio" accessibilityState={{ checked }}
                aria-checked={checked} accessibilityLabel={[name, hint, summary + ' ' + details].filter(Boolean).join('. ')}
                disabled={action.busy} onPress={() => choose(pack)}
                style={({ pressed }) => [styles.option, checked && styles.chosen, pressed && styles.pressed]}>
                <PackMark world={world} color={checked ? colors.accent : colors.muted} />
                <View style={styles.copy}>
                  {!!hint && <Text style={styles.hint}>{hint}</Text>}
                  <Text style={styles.name}>{name}</Text>
                  <Text style={styles.description}>{summary}</Text>
                  <Text style={styles.details}>{details}</Text>
                </View>
                <View style={[styles.radio, checked && styles.checked]}>
                  {checked && <DoopIcon name="check" color={colors.onAccent} size={16} />}
                </View>
              </Pressable>
            );
          })}
        </View>
        {!!others.length && <View>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded }} disabled={action.busy}
            onPress={() => setExpanded(!expanded)} style={styles.link}>
            <Text style={styles.linkText}>{expanded ? 'Hide other cuisines' : 'Browse other cuisines'}</Text>
            <DoopIcon name={expanded ? 'chevronDown' : 'chevronRight'} size={16} color={colors.accent} />
          </Pressable>
          {expanded && others.map(pack => (
            <Pressable key={pack.pack_id} accessibilityRole="button" disabled={action.busy}
              onPress={() => choose(pack)} style={styles.region}>
              <Text style={styles.regionName}>{pack.name}</Text>
              <Text style={styles.note}>{sizeLabel(pack)}</Text>
            </Pressable>
          ))}
        </View>}
      </>}
    </ScrollView>
    <View style={styles.footer}>
      <ErrorMessage message={downloadError ?? (failed ? 'Download failed. Try again or get the pack later in Settings.' : action.error)} />
      {progress && <View style={styles.track} accessibilityRole="progressbar" accessibilityLabel="Download"
        accessibilityValue={{ min: 0, max: 100, now: percent }}>
        <View style={[styles.fill, { width: `${percent}%` }]} />
      </View>}
      {selected ? <ConsolePrimaryButton label={label} onPress={start} disabled={action.busy || loading || !next} />
        : (packs || installedError) && <ConsolePrimaryButton label="Try again" disabled={action.busy} onPress={retry} />}
      {progress?.phase === 'downloading'
        ? <Pressable accessibilityRole="button" onPress={() => download.current?.abort()} style={styles.link}>
            <Text style={styles.note}>Cancel download</Text>
          </Pressable>
        : <Pressable accessibilityRole="button" disabled={action.busy} onPress={() => void action.run(finish)} style={styles.link}>
            <Text style={styles.note}>{current ? 'Keep my current packs' : 'Skip for now'}</Text>
          </Pressable>}
    </View>
  </>;
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: SCREEN_GUTTER, paddingTop: 4, paddingBottom: 24, gap: 14 },
  intro: { ...fontFace(), fontSize: 16, lineHeight: 24, color: colors.muted, marginBottom: 8 },
  status: { paddingVertical: 54, gap: 12, alignItems: 'center' },
  options: { gap: 12 },
  option: { flexDirection: 'row', gap: 12, padding: 16, borderRadius: 18, borderWidth: 1.5, borderColor: colors.border },
  chosen: { backgroundColor: colors.surface, borderColor: colors.accent },
  pressed: { opacity: 0.75 },
  copy: { flex: 1, gap: 5 },
  hint: { ...fontFace('bold'), color: colors.accent, fontSize: 12 },
  name: { ...fontFace('extrabold'), fontSize: 19, letterSpacing: -0.45, color: colors.ink },
  description: { ...fontFace(), color: colors.muted, fontSize: 14, lineHeight: 20 },
  details: { ...fontFace('bold'), ...tabularNums, fontSize: 13, color: colors.ink, marginTop: 8 },
  radio: { width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  checked: { borderColor: colors.accent, backgroundColor: colors.accent },
  link: { flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', minHeight: 48 },
  linkText: { ...fontFace('bold'), color: colors.accent, fontSize: 14 },
  region: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, borderTopWidth: 1, borderColor: colors.hairline },
  regionName: { ...fontFace('semibold'), color: colors.ink, flex: 1, fontSize: 15 },
  note: { ...fontFace('semibold'), color: colors.muted, fontSize: 14, textAlign: 'center' },
  track: { height: 4, borderRadius: 2, backgroundColor: colors.track, marginBottom: 6 },
  fill: { height: 4, borderRadius: 2, backgroundColor: colors.accent },
  footer: { paddingTop: 12, paddingBottom: 6, paddingHorizontal: SCREEN_GUTTER, gap: 6, borderTopWidth: 1, borderTopColor: colors.hairline },
});
