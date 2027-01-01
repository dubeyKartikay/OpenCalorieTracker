import * as DocumentPicker from 'expo-document-picker';
import { Link } from 'expo-router';
import { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Svg, { Circle, G, Line, Text as SvgText } from 'react-native-svg';
import { useAction, useAIStatus, useAppRuntime, useHealthStatus } from '../../../app/AppRuntimeContext';
import type { AppPreferences } from '../../../app/controller';
import type { HealthPermissionScope } from '../../../health';
import { hapticSelection, hapticSuccess, hapticWarning } from '../../haptics';
import { colors, fontFace, fontFamily, fontSize, radius, tabularNums } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { ErrorMessage } from '../primitives';
import { BarePill, ConsolePrimaryButton, DimLabel, FlatRow, Hairline, HardwareSwitch } from './shared';

export interface DataSectionProps {
  preferences: AppPreferences | undefined;
}

const HEALTH_LABEL = Platform.OS === 'ios' ? 'Apple Health' : 'Health Connect';

interface WireRowConfig {
  y: number;
  active: boolean;
  activeColor: string;
  title: string;
  subtitle: string;
}

/** Full-width SVG Air-Gap Schematic whose knife-switches visually snap closed or lift open. */
function AirGapSchematic({
  healthWriteActive,
  healthReadActive,
  healthPendingPermission,
  healthAvailable,
  barcodeOff,
  aiProductSearch,
  aiLive,
  aiConsentOff,
}: {
  healthWriteActive: boolean;
  healthReadActive: boolean;
  healthPendingPermission: boolean;
  healthAvailable: boolean;
  barcodeOff: boolean;
  aiProductSearch: boolean;
  aiLive: boolean;
  aiConsentOff: boolean;
}) {
  const healthActive = healthAvailable && (healthWriteActive || healthReadActive);
  const healthSub = !healthAvailable
    ? 'Unavailable'
    : healthActive
      ? [healthWriteActive ? 'Nutrition ↑' : null, healthReadActive ? 'Weight ↓' : null]
          .filter(Boolean)
          .join(' · ')
      : healthPendingPermission
        ? 'Permission needed'
        : 'Disconnected';

  const wires: readonly WireRowConfig[] = [
    {
      y: 38,
      active: healthActive,
      activeColor: colors.success,
      title: HEALTH_LABEL,
      subtitle: healthSub,
    },
    {
      y: 92,
      active: barcodeOff || aiProductSearch,
      activeColor: colors.warning,
      title: 'Open Food Facts',
      subtitle: aiProductSearch
        ? barcodeOff ? 'Barcodes + AI search' : 'AI search on'
        : barcodeOff ? 'Barcode lookup on' : 'Offline',
    },
    {
      y: 146,
      active: aiLive,
      activeColor: colors.accent,
      title: 'OpenAI',
      subtitle: aiLive
        ? 'Meal analysis on tap'
        : aiConsentOff
          ? 'Permission needed'
          : 'Off',
    },
  ];

  const enabledCount = wires.filter(w => w.active).length;

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={`Data sharing. ${enabledCount} of 3 connections enabled. ${wires
        .map(w => `${w.title}, ${w.active ? 'enabled' : 'disabled'}, ${w.subtitle}`)
        .join(', ')}.`}
      style={styles.schematicWrap}
    >
      <Svg viewBox="0 0 330 222" width="100%" height={222} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
        {/* Local Device Bus */}
        <Line
          x1={24}
          y1={14}
          x2={24}
          y2={198}
          stroke={colors.success}
          strokeWidth={3.2}
          strokeLinecap="round"
        />
        <G transform="rotate(-90 12 106)">
          <SvgText
            x={12}
            y={106}
            fill={colors.success}
            fontSize={9.5}
            fontWeight="800"
            fontFamily={fontFamily.extrabold}
            textAnchor="middle"
            letterSpacing={1.8}
          >
            THIS DEVICE
          </SvgText>
        </G>

        {/* Vertical Air Gap Divider */}
        <Line
          x1={120}
          y1={8}
          x2={120}
          y2={204}
          stroke={colors.border}
          strokeWidth={1}
          strokeDasharray="3 4"
        />
        <SvgText
          x={120}
          y={218}
          fill={colors.muted}
          opacity={0.68}
          fontSize={9.5}
          fontWeight="800"
          fontFamily={fontFamily.extrabold}
          textAnchor="middle"
        >
          DATA SHARING
        </SvgText>

        {/* 3 Knife-Switch Wires */}
        {wires.map(wire => {
          const lineStroke = wire.active ? wire.activeColor : colors.border;
          return (
            <G key={wire.title}>
              <Line x1={24} y1={wire.y} x2={98} y2={wire.y} stroke={lineStroke} strokeWidth={2} />
              {wire.active ? (
                <Line
                  x1={98}
                  y1={wire.y}
                  x2={142}
                  y2={wire.y}
                  stroke={wire.activeColor}
                  strokeWidth={2.4}
                  strokeLinecap="round"
                />
              ) : (
                <Line
                  x1={98}
                  y1={wire.y}
                  x2={132}
                  y2={wire.y - 16}
                  stroke={colors.muted}
                  opacity={0.6}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                />
              )}
              <Circle
                cx={98}
                cy={wire.y}
                r={3.6}
                fill={wire.active ? wire.activeColor : colors.border}
              />
              <Circle
                cx={142}
                cy={wire.y}
                r={3.6}
                fill={wire.active ? wire.activeColor : colors.border}
              />
              <Line x1={142} y1={wire.y} x2={162} y2={wire.y} stroke={lineStroke} strokeWidth={2} />
              <SvgText
                x={170}
                y={wire.y - 3}
                fill={colors.ink}
                fontSize={13.5}
                fontWeight="700"
                fontFamily={fontFamily.bold}
              >
                {wire.title}
              </SvgText>
              <SvgText
                x={170}
                y={wire.y + 13}
                fill={colors.muted}
                fontSize={11}
                fontFamily={fontFamily.medium}
              >
                {wire.subtitle}
              </SvgText>
            </G>
          );
        })}

        {/* Wire 4: OS Speech (on-tap dashed line) */}
        <Line
          x1={24}
          y1={190}
          x2={162}
          y2={190}
          stroke={colors.border}
          strokeWidth={1.6}
          strokeDasharray="3 3"
        />
        <SvgText
          x={170}
          y={194}
          fill={colors.muted}
          fontSize={12.5}
          fontWeight="600"
          fontFamily={fontFamily.semibold}
        >
          Dictation on tap
        </SvgText>
      </Svg>
    </View>
  );
}

/** Data (Privacy, Health & Backup) instrument with Wires & Backup/Reset modes. */
export function DataSection({ preferences }: DataSectionProps) {
  const runtime = useAppRuntime();
  const { controller } = runtime;
  const health = useHealthStatus();
  const ai = useAIStatus();
  const action = useAction();

  const [subTab, setSubTab] = useState<'wires' | 'backup'>('wires');
  const [healthMessage, setHealthMessage] = useState('');

  // Backup & Restore state
  const [json, setJson] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [preview, setPreview] = useState<ReturnType<typeof controller.previewRestore> | null>(null);
  const [restoreMode, setRestoreMode] = useState<'merge' | 'replace'>('merge');
  const [replaceArmed, setReplaceArmed] = useState(false);
  const [completedExport, setCompletedExport] = useState<{
    contents: string;
    filename: string;
    savedPath: string;
  } | null>(null);
  const [backupMessage, setBackupMessage] = useState('');
  const [csv, setCsv] = useState('');

  // Local data wipe state
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleted, setDeleted] = useState(false);

  const available = health.value?.capability.available === true;
  const healthWriteGranted = Boolean(health.value?.permissions.nutritionWrite);
  const healthReadGranted = Boolean(health.value?.permissions.weightRead);
  const healthConnected = healthWriteGranted || healthReadGranted;
  const healthWrite = preferences?.healthNutritionWriteEnabled ?? false;
  const healthRead = preferences?.healthWeightReadEnabled ?? false;
  const healthWriteActive = available && healthWrite && healthWriteGranted;
  const healthReadActive = available && healthRead && healthReadGranted;
  const healthPendingPermission =
    available && ((healthWrite && !healthWriteGranted) || (healthRead && !healthReadGranted));
  const barcodeOff = preferences?.allowLiveOffLookup ?? false;
  const aiProductSearch = preferences?.allowAIProductSearch ?? false;
  const aiHasCredentials = ai.value != null && ai.value.mode !== 'disconnected';
  const aiLive = aiHasCredentials && Boolean(ai.value?.consentAccepted);
  const aiConsentOff = aiHasCredentials && !ai.value?.consentAccepted;

  const handleConnectHealth = () => {
    const scopes: HealthPermissionScope[] = [];
    if (healthWrite) scopes.push('nutrition_write');
    if (healthRead) scopes.push('weight_read');
    void action.run(async () => {
      const granted = await controller.requestHealthPermissions(
        scopes.length ? scopes : ['nutrition_write', 'weight_read'],
      );
      setHealthMessage(
        `Nutrition write: ${granted.nutritionWrite ? 'granted' : 'not granted'} · Weight read: ${granted.weightRead ? 'granted' : 'not granted'}`,
      );
    });
  };

  const handleSyncWeight = () => {
    void action.run(async () => {
      const result = await controller.syncWeightFromHealth();
      setHealthMessage(
        `${result.imported} imported · ${result.skippedDuplicates + result.skippedOwnWrites} skipped.${result.error ? ` ${result.error}` : ''}`,
      );
    });
  };

  const updateJson = (text: string) => {
    setJson(text);
    setPreview(null);
    setRestoreMode('merge');
    setReplaceArmed(false);
    setBackupMessage('');
  };

  const handleExportJson = () => {
    void action.run(async () => {
      const filename = 'open-calorie-tracker-backup-v2.json';
      const exported = await controller.exportJson();
      const savedPath = await runtime.saveBackup(exported, filename);
      updateJson(exported);
      setCsv('');
      setCompletedExport({ contents: exported, filename, savedPath });
      hapticSuccess();
    });
  };

  const handleExportCsv = (kind: 'diary' | 'weight') => {
    void action.run(async () => {
      const filename = `open-calorie-tracker-${kind}.csv`;
      const contents =
        kind === 'diary'
          ? await controller.exportDiaryCsv()
          : await controller.exportWeightCsv();
      const savedPath = await runtime.saveBackup(contents, filename);
      setCsv(contents);
      setCompletedExport({ contents, filename, savedPath });
      hapticSuccess();
    });
  };

  const handleDeleteLocalData = () => {
    void action.run(async () => {
      await controller.deleteLocalData({ clearSandboxExports: runtime.clearSandboxExports });
      hapticWarning();
      setDeleteArmed(false);
      setDeleted(true);
      setJson('');
      setPreview(null);
      setRestoreMode('merge');
      setReplaceArmed(false);
      setCsv('');
      setCompletedExport(null);
      setBackupMessage('');
    });
  };

  return (
    <View>
      <Link href="https://dubeykartikay.com/opencalorietracker/privacy/" asChild>
        <Pressable
          accessibilityRole="link"
          style={({ pressed }) => [styles.privacyLink, pressed && styles.privacyLinkPressed]}
        >
          <Text style={styles.privacyLinkText}>Privacy Policy</Text>
          <DoopIcon name="external" size={16} color={colors.accent} />
        </Pressable>
      </Link>

      {/* Top 2-pill mode switch: Wires | Vault */}
      <View style={styles.topRow}>
        <BarePill
          label="Connections"
          flex
          selected={subTab === 'wires'}
          accessibilityRole="tab"
          onPress={() => setSubTab('wires')}
        />
        <BarePill
          label="Backups"
          flex
          selected={subTab === 'backup'}
          accessibilityRole="tab"
          onPress={() => setSubTab('backup')}
        />
      </View>

      {subTab === 'wires' ? (
        <View>
          <AirGapSchematic
            healthWriteActive={healthWriteActive}
            healthReadActive={healthReadActive}
            healthPendingPermission={healthPendingPermission}
            healthAvailable={available}
            barcodeOff={barcodeOff}
            aiProductSearch={aiProductSearch}
            aiLive={aiLive}
            aiConsentOff={aiConsentOff}
          />

          <FlatRow>
            <Text style={styles.rowTitle}>Share nutrition</Text>
            <HardwareSwitch
              value={healthWrite}
              disabled={!preferences || action.busy || !available}
              accessibilityLabel={`Write nutrition to ${HEALTH_LABEL}`}
              onValueChange={next =>
                void action.run(() =>
                  controller.updatePreferences({ healthNutritionWriteEnabled: next }),
                )
              }
            />
          </FlatRow>

          <FlatRow>
            <Text style={styles.rowTitle}>Import weight</Text>
            <HardwareSwitch
              value={healthRead}
              disabled={!preferences || action.busy || !available}
              accessibilityLabel={`Read weight from ${HEALTH_LABEL}`}
              onValueChange={next =>
                void action.run(() =>
                  controller.updatePreferences({ healthWeightReadEnabled: next }),
                )
              }
            />
          </FlatRow>

          <FlatRow>
            <Text style={styles.rowTitle}>Look up barcodes online</Text>
            <HardwareSwitch
              value={barcodeOff}
              disabled={!preferences || action.busy}
              accessibilityLabel="Look up unknown barcodes on Open Food Facts"
              onValueChange={allowLiveOffLookup =>
                void action.run(() => controller.updatePreferences({ allowLiveOffLookup }))
              }
            />
          </FlatRow>

          <FlatRow last>
            <View style={styles.searchDescription}>
              <Text style={styles.rowTitle}>AI product search</Text>
              <Text style={styles.microText}>
                When local matches fall short, AI can send brand and product names to Open Food Facts.
              </Text>
            </View>
            <HardwareSwitch
              value={aiProductSearch}
              disabled={!preferences || action.busy}
              accessibilityLabel="Allow AI to search Open Food Facts for unmatched products"
              onValueChange={allowAIProductSearch =>
                void action.run(() => controller.updatePreferences({ allowAIProductSearch }))
              }
            />
          </FlatRow>

          {/* Health Permissions / Sync Actions when native adapter is available */}
          {available ? (
            <>
              <Hairline marginVertical={12} />
              <View style={styles.healthActions}>
                <BarePill
                  label={healthConnected ? 'Permissions' : `Connect ${HEALTH_LABEL}`}
                  selected={!healthConnected}
                  disabled={action.busy}
                  onPress={handleConnectHealth}
                />
                {healthConnected ? (
                  <BarePill
                    label="Sync now"
                    disabled={
                      action.busy || !healthRead || !health.value?.permissions.weightRead
                    }
                    onPress={handleSyncWeight}
                  />
                ) : null}
              </View>
            </>
          ) : null}

          {healthMessage ? (
            <Text accessibilityLiveRegion="polite" style={[styles.microText, styles.statusNote]}>
              {healthMessage}
            </Text>
          ) : null}
          <ErrorMessage message={action.error ?? health.error} />
        </View>
      ) : (
        <View>
          {/* Export Strip */}
          <DimLabel style={styles.subLabel}>EXPORT</DimLabel>
          <View style={styles.exportRow}>
            <BarePill label="Backup" flex disabled={action.busy} onPress={handleExportJson} />
            <BarePill
              label="Diary CSV"
              flex
              disabled={action.busy}
              onPress={() => handleExportCsv('diary')}
            />
            <BarePill
              label="Weight CSV"
              flex
              disabled={action.busy}
              onPress={() => handleExportCsv('weight')}
            />
          </View>

          {completedExport?.savedPath ? (
            <Text selectable style={[styles.microTabular, styles.savedPath]}>
              Saved: {completedExport.savedPath}
            </Text>
          ) : null}

          {completedExport && runtime.shareBackup ? (
            <View style={styles.shareRow}>
              <BarePill
                label={Platform.OS === 'android' ? 'Save copy to folder' : 'Share export file'}
                selected
                disabled={action.busy}
                onPress={() =>
                  void action.run(async () => {
                    const dest = await runtime.shareBackup!(
                      completedExport.contents,
                      completedExport.filename,
                      completedExport.savedPath || undefined,
                    );
                    if (dest) {
                      setBackupMessage(
                        Platform.OS === 'android'
                          ? 'Export saved to selected folder.'
                          : 'Export shared.',
                      );
                    }
                  })
                }
              />
            </View>
          ) : null}

          {csv ? (
            <ScrollView style={styles.csvPreview} nestedScrollEnabled>
              <Text selectable style={styles.microTabular}>
                {csv}
              </Text>
            </ScrollView>
          ) : null}

          <Hairline marginVertical={16} />

          {/* Import JSON */}
          <DimLabel style={styles.subLabel}>IMPORT</DimLabel>
          <View style={styles.importActions}>
            <BarePill
              label="File"
              flex
              disabled={action.busy}
              onPress={() =>
                void action.run(async () => {
                  const picked = await DocumentPicker.getDocumentAsync({
                    type: '*/*',
                    copyToCacheDirectory: true,
                  });
                  if (!picked.canceled && picked.assets[0]) {
                    updateJson(await runtime.readTextFile(picked.assets[0].uri));
                    setPasteOpen(true);
                  }
                })
              }
            />
            <BarePill
              label={pasteOpen ? 'Hide' : 'Paste'}
              flex
              selected={pasteOpen}
              disabled={action.busy}
              onPress={() => setPasteOpen(open => !open)}
            />
            {json.trim() ? (
              <BarePill
                label="Preview"
                selected
                disabled={action.busy}
                onPress={() =>
                  void action.run(async () => {
                    setPreview(controller.previewRestore(json));
                  })
                }
              />
            ) : null}
          </View>

          {pasteOpen ? (
            <TextInput
              accessibilityLabel="Backup JSON"
              value={json}
              onChangeText={updateJson}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="Paste exported JSON backup…"
              placeholderTextColor={colors.muted}
              style={styles.jsonInput}
            />
          ) : null}

          {/* Validated Restore Preview: 4-column tabular stat strip + Merge vs Replace */}
          {preview ? (
            <View style={styles.previewBlock}>
              <View style={styles.statStrip}>
                {[
                  ['Days', preview.days],
                  ['Entries', preview.entries],
                  ['Foods', preview.foods],
                  ['Weights', preview.weighIns],
                ].map(([label, val]) => (
                  <View key={String(label)} style={styles.statCol}>
                    <Text style={styles.statVal}>{Number(val).toLocaleString()}</Text>
                    <Text style={styles.statLbl}>{label}</Text>
                  </View>
                ))}
              </View>

              <Text style={styles.microTabular}>
                {preview.bundle.meals.length} saved meals · {preview.bundle.recipe_batches.length} batches ·{' '}
                {preview.goals} goals · {preview.waterLogs} water entries · {preview.packs} food packs
              </Text>

              {preview.droppedDuplicateGoals > 0 ? (
                <Text style={[styles.microText, { color: colors.warning, opacity: 1 }]}>
                  {`${preview.droppedDuplicateGoals} duplicate daily goal ${preview.droppedDuplicateGoals === 1 ? 'entry' : 'entries'} will be skipped.`}
                </Text>
              ) : null}

              <View style={styles.modeGrid} accessibilityRole="radiogroup" accessibilityLabel="Restore mode">
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: restoreMode === 'merge' }}
                  aria-checked={restoreMode === 'merge'}
                  disabled={action.busy}
                  onPress={() => {
                    hapticSelection();
                    setRestoreMode('merge');
                    setReplaceArmed(false);
                  }}
                  style={({ pressed }) => [
                    styles.modeTile,
                    restoreMode === 'merge' && styles.modeTileActive,
                    pressed && styles.pressed,
                  ]}
                >
                  <DoopIcon
                    name="merge"
                    size={18}
                    color={restoreMode === 'merge' ? colors.accent : colors.muted}
                  />
                  <Text
                    style={[
                      styles.modeTitle,
                      restoreMode === 'merge' && { color: colors.accent },
                    ]}
                  >
                    Merge
                  </Text>
                  <Text style={styles.modeSub}>Keep existing</Text>
                </Pressable>

                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: restoreMode === 'replace' }}
                  aria-checked={restoreMode === 'replace'}
                  disabled={action.busy}
                  onPress={() => {
                    hapticSelection();
                    setRestoreMode('replace');
                    setReplaceArmed(false);
                  }}
                  style={({ pressed }) => [
                    styles.modeTile,
                    restoreMode === 'replace' && styles.modeTileDanger,
                    pressed && styles.pressed,
                  ]}
                >
                  <DoopIcon
                    name="swap"
                    size={18}
                    color={restoreMode === 'replace' ? colors.danger : colors.muted}
                  />
                  <Text
                    style={[
                      styles.modeTitle,
                      restoreMode === 'replace' && { color: colors.danger },
                    ]}
                  >
                    Replace
                  </Text>
                  <Text style={styles.modeSub}>Clear first</Text>
                </Pressable>
              </View>

              {restoreMode === 'replace' ? (
                <Text style={[styles.microText, { color: colors.warning, opacity: 1 }]}>
                  Replace clears current diary, library, goals, local settings, and third-party food packs before restoring this backup.
                </Text>
              ) : null}

              {restoreMode === 'replace' && replaceArmed ? (
                <View style={styles.deleteBtns}>
                  <BarePill
                    label="Cancel"
                    disabled={action.busy}
                    onPress={() => setReplaceArmed(false)}
                  />
                  <BarePill
                    label="Confirm replace"
                    danger
                    disabled={action.busy}
                    onPress={() =>
                      void action.run(async () => {
                        const outcome = await controller.restoreJson(json, 'replace');
                        setPreview(null);
                        setRestoreMode('merge');
                        setReplaceArmed(false);
                        hapticSuccess();
                        setBackupMessage(
                          outcome.packErrors.length
                            ? 'Backup restored. Download or import the missing food packs again in Settings.'
                            : 'Backup restored.',
                        );
                      })
                    }
                  />
                </View>
              ) : (
                <ConsolePrimaryButton
                  label={`Restore backup · ${restoreMode === 'merge' ? 'Merge' : 'Replace'}`}
                  disabled={action.busy}
                  onPress={() => {
                    if (restoreMode === 'replace') {
                      hapticWarning();
                      setReplaceArmed(true);
                      return;
                    }
                    void action.run(async () => {
                      const outcome = await controller.restoreJson(json, 'merge');
                      setPreview(null);
                      setRestoreMode('merge');
                      setReplaceArmed(false);
                      hapticSuccess();
                      setBackupMessage(
                        outcome.packErrors.length
                          ? 'Backup restored. Download or import the missing food packs again in Settings.'
                          : 'Backup restored.',
                      );
                    });
                  }}
                />
              )}
            </View>
          ) : null}

          {backupMessage ? (
            <Text accessibilityLiveRegion="polite" style={[styles.microText, styles.statusNote]}>
              {backupMessage}
            </Text>
          ) : null}

          <Hairline marginVertical={16} />

          {/* Quiet Red Delete Local Data Row with Inline Confirmation */}
          <FlatRow last>
            <Text style={[styles.rowTitle, { color: colors.danger }]}>Delete local data</Text>
            <BarePill
              label={deleteArmed ? 'Cancel' : 'Wipe'}
              danger={!deleteArmed}
              compact
              disabled={action.busy}
              onPress={() => setDeleteArmed(armed => !armed)}
            />
          </FlatRow>

          {deleteArmed ? (
            <View style={styles.deleteConfirm}>
              <Text style={styles.microText}>
                Clears diary, library, goals, photos &amp; settings on this device. Cannot be undone.
              </Text>
              <View style={styles.deleteBtns}>
                <BarePill
                  label="Cancel"
                  disabled={action.busy}
                  onPress={() => setDeleteArmed(false)}
                />
                <BarePill
                  label="Confirm delete"
                  danger
                  disabled={action.busy}
                  onPress={handleDeleteLocalData}
                />
              </View>
            </View>
          ) : null}

          {deleted ? (
            <Text accessibilityLiveRegion="polite" style={[styles.microText, styles.statusNote]}>
              Local data deleted.
            </Text>
          ) : null}

          <ErrorMessage message={action.error} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  privacyLink: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 10,
  },
  privacyLinkPressed: {
    opacity: 0.7,
  },
  privacyLinkText: {
    ...fontFace('bold'),
    fontSize: 15,
    color: colors.accent,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 14,
  },
  schematicWrap: {
    width: '100%',
    marginBottom: 6,
  },
  searchDescription: { flex: 1, gap: 4 },
  rowTitle: {
    flexShrink: 1,
    ...fontFace('bold'),
    fontSize: 15,
    color: colors.ink,
  },
  healthActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  statusNote: {
    marginTop: 8,
    color: colors.ink,
    opacity: 0.9,
  },
  subLabel: {
    marginBottom: 8,
  },
  exportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  savedPath: {
    marginTop: 8,
  },
  shareRow: {
    marginTop: 8,
    alignItems: 'flex-start',
  },
  csvPreview: {
    maxHeight: 150,
    marginTop: 10,
    paddingVertical: 8,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
  },
  importActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  jsonInput: {
    ...fontFace('medium'),
    ...tabularNums,
    marginTop: 10,
    minHeight: 110,
    maxHeight: 200,
    color: colors.ink,
    fontSize: fontSize.t12,
    textAlignVertical: 'top',
    paddingVertical: 8,
    paddingHorizontal: 2,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  previewBlock: {
    marginTop: 14,
    gap: 10,
  },
  statStrip: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
    paddingVertical: 10,
  },
  statCol: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  statVal: {
    ...fontFace('extrabold'),
    ...tabularNums,
    fontSize: fontSize.t20,
    color: colors.ink,
  },
  statLbl: {
    ...fontFace('semibold'),
    fontSize: 11.5,
    color: colors.muted,
    opacity: 0.78,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  modeGrid: {
    flexDirection: 'row',
    gap: 8,
  },
  modeTile: {
    flex: 1,
    borderRadius: radius.r12,
    borderWidth: 1,
    borderColor: colors.hairline,
    paddingVertical: 14,
    paddingHorizontal: 10,
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'transparent',
  },
  modeTileActive: {
    borderColor: colors.accent,
    backgroundColor: 'rgba(122,162,247,0.12)',
  },
  modeTileDanger: {
    borderColor: colors.danger,
    backgroundColor: 'rgba(247,118,142,0.12)',
  },
  modeTitle: {
    ...fontFace('extrabold'),
    fontSize: 14.5,
    color: colors.ink,
  },
  modeSub: {
    ...fontFace('medium'),
    fontSize: 12,
    color: colors.muted,
    opacity: 0.78,
  },
  deleteConfirm: {
    paddingVertical: 12,
    borderTopWidth: 1,
    borderColor: colors.hairline,
    gap: 10,
  },
  deleteBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
  },
  microText: {
    ...fontFace('medium'),
    fontSize: 13,
    lineHeight: 19,
    color: colors.muted,
    opacity: 0.8,
  },
  microTabular: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: 13,
    lineHeight: 19,
    color: colors.muted,
    opacity: 0.8,
  },
  pressed: {
    opacity: 0.72,
  },
});
