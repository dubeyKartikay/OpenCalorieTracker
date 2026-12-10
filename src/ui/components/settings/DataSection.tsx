import * as DocumentPicker from 'expo-document-picker';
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
  healthWrite,
  healthRead,
  healthAvailable,
  barcodeOff,
  aiConnected,
}: {
  healthWrite: boolean;
  healthRead: boolean;
  healthAvailable: boolean;
  barcodeOff: boolean;
  aiConnected: boolean;
}) {
  const healthActive = healthAvailable && (healthWrite || healthRead);
  const healthSub = !healthAvailable
    ? 'Unavailable'
    : healthActive
      ? [healthWrite ? '↑ Macros' : null, healthRead ? '↓ Weight' : null].filter(Boolean).join(' · ')
      : 'Disconnected';

  const wires: readonly WireRowConfig[] = [
    {
      y: 34,
      active: healthActive,
      activeColor: colors.success,
      title: HEALTH_LABEL,
      subtitle: healthSub,
    },
    {
      y: 82,
      active: barcodeOff,
      activeColor: colors.warning,
      title: 'Open Food Facts',
      subtitle: barcodeOff ? 'Unknown barcode digits' : 'Open (offline)',
    },
    {
      y: 130,
      active: aiConnected,
      activeColor: colors.accent,
      title: 'OpenAI',
      subtitle: aiConnected ? 'Meal input · on tap' : 'Open (off)',
    },
  ];

  const closedCount = wires.filter(w => w.active).length;

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={`Air-gap schematic: ${closedCount} of 3 external switches closed. ${wires
        .map(w => `${w.title} ${w.active ? 'closed' : 'open'}`)
        .join(', ')}.`}
      style={styles.schematicWrap}
    >
      <Svg viewBox="0 0 326 198" width="100%" height={198} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
        {/* Local Device Bus */}
        <Line
          x1={22}
          y1={14}
          x2={22}
          y2={178}
          stroke={colors.success}
          strokeWidth={3}
          strokeLinecap="round"
        />
        <G transform="rotate(-90 11 96)">
          <SvgText
            x={11}
            y={96}
            fill={colors.success}
            fontSize={8.5}
            fontWeight="800"
            fontFamily={fontFamily.extrabold}
            textAnchor="middle"
            letterSpacing={1.8}
          >
            LOCAL DEVICE
          </SvgText>
        </G>

        {/* Vertical Air Gap Divider */}
        <Line
          x1={126}
          y1={8}
          x2={126}
          y2={184}
          stroke={colors.border}
          strokeWidth={1}
          strokeDasharray="3 4"
        />
        <SvgText
          x={126}
          y={195}
          fill={colors.muted}
          opacity={0.55}
          fontSize={8}
          fontWeight="800"
          fontFamily={fontFamily.extrabold}
          textAnchor="middle"
        >
          AIR GAP
        </SvgText>

        {/* 3 Knife-Switch Wires */}
        {wires.map(wire => {
          const lineStroke = wire.active ? wire.activeColor : colors.border;
          return (
            <G key={wire.title}>
              <Line x1={22} y1={wire.y} x2={106} y2={wire.y} stroke={lineStroke} strokeWidth={1.8} />
              {wire.active ? (
                <Line
                  x1={106}
                  y1={wire.y}
                  x2={148}
                  y2={wire.y}
                  stroke={wire.activeColor}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                />
              ) : (
                <Line
                  x1={106}
                  y1={wire.y}
                  x2={138}
                  y2={wire.y - 15}
                  stroke={colors.muted}
                  opacity={0.55}
                  strokeWidth={2}
                  strokeLinecap="round"
                />
              )}
              <Circle
                cx={106}
                cy={wire.y}
                r={3.2}
                fill={wire.active ? wire.activeColor : colors.border}
              />
              <Circle
                cx={148}
                cy={wire.y}
                r={3.2}
                fill={wire.active ? wire.activeColor : colors.border}
              />
              <Line x1={148} y1={wire.y} x2={170} y2={wire.y} stroke={lineStroke} strokeWidth={1.8} />
              <SvgText
                x={178}
                y={wire.y - 3}
                fill={colors.ink}
                fontSize={12}
                fontWeight="700"
                fontFamily={fontFamily.bold}
              >
                {wire.title}
              </SvgText>
              <SvgText
                x={178}
                y={wire.y + 11}
                fill={colors.muted}
                fontSize={9.5}
                fontFamily={fontFamily.medium}
              >
                {wire.subtitle}
              </SvgText>
            </G>
          );
        })}

        {/* Wire 4: OS Speech (on-tap dashed line) */}
        <Line
          x1={22}
          y1={170}
          x2={170}
          y2={170}
          stroke={colors.border}
          strokeWidth={1.4}
          strokeDasharray="3 3"
        />
        <SvgText
          x={178}
          y={173}
          fill={colors.muted}
          fontSize={11}
          fontWeight="600"
          fontFamily={fontFamily.semibold}
        >
          OS Speech (mic tap)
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
  const [savedPath, setSavedPath] = useState('');
  const [lastExport, setLastExport] = useState<{ contents: string; filename: string } | null>(null);
  const [backupMessage, setBackupMessage] = useState('');
  const [csv, setCsv] = useState('');

  // Local data wipe state
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleted, setDeleted] = useState(false);

  const available = health.value?.capability.available === true;
  const healthConnected = !!(
    health.value?.permissions.nutritionWrite || health.value?.permissions.weightRead
  );
  const healthWrite = preferences?.healthNutritionWriteEnabled ?? false;
  const healthRead = preferences?.healthWeightReadEnabled ?? false;
  const barcodeOff = preferences?.allowLiveOffLookup ?? false;
  const aiConnected = ai.value != null && ai.value.mode !== 'disconnected';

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
    setBackupMessage('');
  };

  const handleExportJson = () => {
    void action.run(async () => {
      const filename = 'open-calorie-tracker-backup-v2.json';
      const exported = await controller.exportJson();
      updateJson(exported);
      setLastExport({ contents: exported, filename });
      setCsv('');
      setSavedPath(await runtime.saveBackup(exported, filename));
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
      setCsv(contents);
      setLastExport({ contents, filename });
      setSavedPath(await runtime.saveBackup(contents, filename));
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
      setCsv('');
      setSavedPath('');
      setLastExport(null);
      setBackupMessage('');
    });
  };

  return (
    <View>
      {/* Top 2-pill mode switch: Wires | Backup & Reset */}
      <View style={styles.topRow}>
        <DimLabel>{subTab === 'wires' ? 'AIR-GAP SCHEMATIC' : 'LOCAL VAULT'}</DimLabel>
        <View style={styles.pillSwitch}>
          <BarePill
            label="Wires"
            compact
            selected={subTab === 'wires'}
            accessibilityRole="tab"
            onPress={() => setSubTab('wires')}
          />
          <BarePill
            label="Backup & Reset"
            compact
            selected={subTab === 'backup'}
            accessibilityRole="tab"
            onPress={() => setSubTab('backup')}
          />
        </View>
      </View>

      {subTab === 'wires' ? (
        <View>
          <AirGapSchematic
            healthWrite={healthWrite}
            healthRead={healthRead}
            healthAvailable={available}
            barcodeOff={barcodeOff}
            aiConnected={aiConnected}
          />

          <FlatRow>
            <View style={styles.rowCopy}>
              <Text style={styles.rowTitle}>↑ Write nutrition</Text>
              <Text style={styles.microText}>Energy · Protein · Carbs · Fat</Text>
            </View>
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
            <View style={styles.rowCopy}>
              <Text style={styles.rowTitle}>↓ Read weight</Text>
              <Text style={styles.microText}>Import {HEALTH_LABEL} weigh-ins</Text>
            </View>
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

          <FlatRow last>
            <View style={styles.rowCopy}>
              <Text style={styles.rowTitle}>Open Food Facts</Text>
              <Text style={styles.microText}>Unknown barcode digits only</Text>
            </View>
            <HardwareSwitch
              value={barcodeOff}
              disabled={!preferences || action.busy}
              accessibilityLabel="Look up unknown barcodes on Open Food Facts"
              onValueChange={allowLiveOffLookup =>
                void action.run(() => controller.updatePreferences({ allowLiveOffLookup }))
              }
            />
          </FlatRow>

          <Hairline marginVertical={12} />

          {/* Health Permissions / Sync Actions or Capability Note */}
          {available ? (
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
          ) : (
            <Text style={styles.microText}>
              {health.loading
                ? 'Checking health support…'
                : (health.value?.capability.description ?? `${HEALTH_LABEL} unavailable on this device.`)}
            </Text>
          )}

          {healthMessage ? (
            <Text accessibilityLiveRegion="polite" style={[styles.microText, styles.statusNote]}>
              {healthMessage}
            </Text>
          ) : null}
          <ErrorMessage message={action.error ?? health.error} />
        </View>
      ) : (
        <View>
          {/* Export Snapshot Strip */}
          <DimLabel style={styles.subLabel}>EXPORT SNAPSHOT · KEYS EXCLUDED</DimLabel>
          <View style={styles.exportRow}>
            <BarePill label="Full JSON" flex disabled={action.busy} onPress={handleExportJson} />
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

          {savedPath ? (
            <Text selectable style={[styles.microTabular, styles.savedPath]}>
              Saved: {savedPath}
            </Text>
          ) : null}

          {lastExport && runtime.shareBackup ? (
            <View style={styles.shareRow}>
              <BarePill
                label={Platform.OS === 'android' ? 'Save copy to folder' : 'Share export file'}
                selected
                disabled={action.busy}
                onPress={() =>
                  void action.run(async () => {
                    const dest = await runtime.shareBackup!(
                      lastExport.contents,
                      lastExport.filename,
                      savedPath || undefined,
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

          {/* Import JSON Backup */}
          <DimLabel style={styles.subLabel}>IMPORT JSON BACKUP</DimLabel>
          <View style={styles.importActions}>
            <BarePill
              label="Open JSON file"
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
              label={pasteOpen ? 'Hide JSON' : 'Paste JSON'}
              selected={pasteOpen}
              disabled={action.busy}
              onPress={() => setPasteOpen(open => !open)}
            />
            {json.trim() ? (
              <BarePill
                label="Validate & preview"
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
                    <Text style={styles.statVal}>{Number(val).toLocaleString('en-US')}</Text>
                    <Text style={styles.statLbl}>{label}</Text>
                  </View>
                ))}
              </View>

              <Text style={styles.microTabular}>
                {preview.bundle.meals.length} saved meals · {preview.bundle.recipe_batches.length} batches ·{' '}
                {preview.goals} goals · {preview.waterLogs} water · {preview.packs} pack records
              </Text>

              {preview.droppedDuplicateGoals > 0 ? (
                <Text style={[styles.microText, { color: colors.warning, opacity: 1 }]}>
                  {`${preview.droppedDuplicateGoals} duplicate same-day goal ${preview.droppedDuplicateGoals === 1 ? 'entry' : 'entries'} in this legacy backup will be deduplicated.`}
                </Text>
              ) : null}

              <View style={styles.modeGrid} accessibilityRole="radiogroup" accessibilityLabel="Restore mode">
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: restoreMode === 'merge' }}
                  disabled={action.busy}
                  onPress={() => {
                    hapticSelection();
                    setRestoreMode('merge');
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
                  disabled={action.busy}
                  onPress={() => {
                    hapticSelection();
                    setRestoreMode('replace');
                  }}
                  style={({ pressed }) => [
                    styles.modeTile,
                    restoreMode === 'replace' && styles.modeTileActive,
                    pressed && styles.pressed,
                  ]}
                >
                  <DoopIcon
                    name="swap"
                    size={18}
                    color={restoreMode === 'replace' ? colors.accent : colors.muted}
                  />
                  <Text
                    style={[
                      styles.modeTitle,
                      restoreMode === 'replace' && { color: colors.accent },
                    ]}
                  >
                    Replace
                  </Text>
                  <Text style={styles.modeSub}>Clear first</Text>
                </Pressable>
              </View>

              <ConsolePrimaryButton
                label={`Restore backup · ${restoreMode === 'merge' ? 'Merge' : 'Replace'}`}
                disabled={action.busy}
                onPress={() =>
                  void action.run(async () => {
                    const outcome = await controller.restoreJson(json, restoreMode);
                    setPreview(null);
                    hapticSuccess();
                    setBackupMessage(
                      outcome.packErrors.length
                        ? `Backup restored, but some food packs could not remount: ${outcome.packErrors.join('; ')}`
                        : 'Backup restored.',
                    );
                  })
                }
              />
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
            <View style={styles.rowCopy}>
              <Text style={[styles.rowTitle, { color: colors.danger }]}>Delete local data</Text>
              <Text style={styles.microText}>Diary, library, goals, photos &amp; settings</Text>
            </View>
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
                Removes this device’s diary, library, meals, batches, goals, photos, cached
                barcodes, sandbox exports, and settings. External files and {HEALTH_LABEL} records
                are untouched. Cannot be undone.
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
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  pillSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  schematicWrap: {
    width: '100%',
    marginBottom: 6,
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTitle: {
    ...fontFace('bold'),
    fontSize: fontSize.t13,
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
    fontSize: fontSize.t18,
    color: colors.ink,
  },
  statLbl: {
    ...fontFace('semibold'),
    fontSize: fontSize.t10,
    color: colors.muted,
    opacity: 0.72,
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
    paddingVertical: 12,
    paddingHorizontal: 8,
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'transparent',
  },
  modeTileActive: {
    borderColor: colors.accent,
    backgroundColor: 'rgba(122,162,247,0.12)',
  },
  modeTitle: {
    ...fontFace('extrabold'),
    fontSize: fontSize.t13,
    color: colors.ink,
  },
  modeSub: {
    ...fontFace('medium'),
    fontSize: fontSize.t10,
    color: colors.muted,
    opacity: 0.75,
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
    fontSize: fontSize.t11,
    lineHeight: 16,
    color: colors.muted,
    opacity: 0.76,
  },
  microTabular: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: fontSize.t11,
    lineHeight: 16,
    color: colors.muted,
    opacity: 0.76,
  },
  pressed: {
    opacity: 0.72,
  },
});
