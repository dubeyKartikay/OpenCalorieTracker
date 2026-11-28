import { useState, type ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { hapticLight, hapticSelection, hapticSuccess, hapticWarning } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { DoopIcon, mealDaypartGlyph } from '../DoopIcons';
import { Button, Input, number, ui } from '../primitives';

export interface SparklePromptRowProps {
  summary: string;
  onPress: () => void;
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
}
export function SparklePromptRow({ summary, onPress, busy, disabled }: SparklePromptRowProps) {
  return <Pressable accessibilityRole="button" accessibilityLabel={summary} accessibilityState={{ disabled: !!disabled || !!busy, busy: !!busy }} disabled={disabled || busy} onPress={() => { hapticLight(); onPress(); }} style={({ pressed }) => [styles.sparkleRow, pressed && styles.pressed]}>
    <DoopIcon name="sparkle" size={17} color={colors.accent} /><Text numberOfLines={1} style={styles.sparkleSummary}>{summary}</Text><Text style={styles.sparkleEnd}>{busy ? '…' : '↵'}</Text>
  </Pressable>;
}
export type DraftPortionCertainty = 'stated' | 'estimated';
export interface DraftItemCardProps {
  name: string;
  sourceLabel: string;
  isEstimatedSource?: boolean | undefined;
  portionText: string;
  portionCertainty: DraftPortionCertainty;
  estimateRangeGrams?: { min_g: number; max_g: number } | null | undefined;
  energyText: string;
  energyUnitLabel?: string | undefined;
  onRemove?: (() => void) | undefined;
  currentAmount?: number | undefined;
  currentUnit?: string | undefined;
  onChangeAmount?: ((nextAmount: number) => void) | undefined;
}

function buildRangePresets(range: { min_g: number; max_g: number }): number[] {
  const min = Math.round(range.min_g);
  const max = Math.round(range.max_g);
  if (max <= min) return max > 0 ? [max] : [];
  const mid = Math.round((min + max) / 2);
  return [...new Set([min, mid, max])].filter(value => value > 0);
}

function stepSizeFor(amount: number, unit?: string): number {
  const normalized = unit?.trim().toLowerCase() ?? '';
  if (normalized === 'g' || normalized === 'ml') {
    if (amount >= 250) return 25;
    if (amount >= 100) return 15;
    return 10;
  }
  return amount < 2 ? 0.5 : 1;
}

export function DraftItemCard({
  name,
  sourceLabel,
  isEstimatedSource,
  portionText,
  portionCertainty,
  estimateRangeGrams,
  energyText,
  energyUnitLabel = 'kcal',
  onRemove,
  currentAmount,
  currentUnit,
  onChangeAmount,
}: DraftItemCardProps) {
  const [editing, setEditing] = useState(false);
  const [amountText, setAmountText] = useState('');
  const estimated = portionCertainty === 'estimated' || Boolean(isEstimatedSource);
  const numericAmount = currentAmount ?? 0;
  const presets = currentUnit?.trim().toLowerCase() === 'g' && estimateRangeGrams
    ? buildRangePresets(estimateRangeGrams)
    : [];
  const step = stepSizeFor(numericAmount, currentUnit);

  const toggleEdit = () => {
    hapticSelection();
    setAmountText(currentAmount !== undefined ? String(currentAmount) : '');
    setEditing(value => !value);
  };

  const applyAmount = (next: number) => {
    if (!onChangeAmount || !Number.isFinite(next) || next <= 0) return;
    const rounded = Number(next.toPrecision(12));
    if (!Number.isFinite(rounded) || rounded <= 0) return;
    setAmountText(String(rounded));
    onChangeAmount(rounded);
  };

  return (
    <View style={[styles.itemCard, editing && styles.itemCardEditing]}>
      <View style={styles.itemRow}>
        <View style={styles.itemCopy}>
          <Text numberOfLines={2} style={styles.name}>{name}</Text>
          <View style={styles.subRow}>
            {onChangeAmount ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Adjust portion for ${name}, ${portionText}`}
                accessibilityState={{ expanded: editing }}
                onPress={toggleEdit}
                style={({ pressed }) => [styles.qtyPill, editing && styles.qtyPillOpen, pressed && styles.pressed]}
              >
                <Text numberOfLines={1} style={[styles.qtyPillText, editing && styles.qtyPillTextOpen]}>
                  {portionText}
                </Text>
                <View style={editing ? styles.chevronOpen : undefined}>
                  <DoopIcon name="chevronDown" size={12} color={editing ? colors.accent : colors.muted} />
                </View>
              </Pressable>
            ) : (
              <View style={styles.qtyPill}>
                <Text numberOfLines={1} style={styles.qtyPillText}>{portionText}</Text>
              </View>
            )}
          </View>
          <Text style={styles.estTag}>
            {isEstimatedSource ? 'AI estimate' : sourceLabel} · {portionCertainty === 'estimated' ? 'Estimated portion' : 'Stated portion'}
          </Text>
          {portionCertainty === 'estimated' && estimateRangeGrams && (
            <Text style={styles.estTag}>{number(estimateRangeGrams.min_g, 1)}–{number(estimateRangeGrams.max_g, 1)} g estimated</Text>
          )}
        </View>
        <View style={styles.itemRight}>
          <Text style={styles.itemEnergy}>
            {estimated && !/^[≈~]/.test(energyText) ? <Text style={styles.tilde}>~</Text> : null}
            {energyText}
            <Text style={styles.energyUnit}> {energyUnitLabel}</Text>
          </Text>
          {onRemove && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove ${name}`}
              onPress={() => { hapticWarning(); onRemove(); }}
              style={styles.removeButton}
            >
              <DoopIcon name="close" size={14} color={colors.muted} />
            </Pressable>
          )}
        </View>
      </View>

      {editing && onChangeAmount && (
        <View style={styles.portionDrawer}>
          {presets.length > 1 && (
            <View style={styles.presetRow}>
              {presets.map((preset, index) => {
                const selected = Math.abs(numericAmount - preset) < 0.5;
                const isMax = index === presets.length - 1;
                return (
                  <Pressable
                    key={preset}
                    accessibilityRole="button"
                    accessibilityLabel={`${preset} g${isMax ? ' maximum estimate' : ''}`}
                    accessibilityState={{ selected }}
                    onPress={() => { hapticSelection(); applyAmount(preset); }}
                    style={({ pressed }) => [styles.presetChip, selected && styles.presetChipSelected, pressed && styles.pressed]}
                  >
                    <Text style={[styles.presetText, selected && styles.presetTextSelected]}>
                      {number(preset)} g{isMax ? ' · max' : ''}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
          <View style={styles.stepperRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Decrease ${name} amount`}
              onPress={() => { hapticLight(); applyAmount(numericAmount > step ? numericAmount - step : numericAmount / 2); }}
              style={({ pressed }) => [styles.stepButton, pressed && styles.pressed]}
            >
              <Text style={styles.stepButtonText}>−</Text>
            </Pressable>
            <View style={styles.qtyInputWrap}>
              <TextInput
                accessibilityLabel={`Amount${currentUnit ? ` (${currentUnit})` : ''}`}
                value={amountText}
                keyboardType="decimal-pad"
                selectTextOnFocus
                onChangeText={next => {
                  setAmountText(next);
                  const value = Number(next.trim().replace(',', '.'));
                  if (next.trim() && Number.isFinite(value) && value > 0) onChangeAmount(value);
                }}
                style={styles.qtyInput}
              />
              {!!currentUnit && <Text style={styles.qtyInputUnit}>{currentUnit}</Text>}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Increase ${name} amount`}
              onPress={() => { hapticLight(); applyAmount(numericAmount + step); }}
              style={({ pressed }) => [styles.stepButton, pressed && styles.pressed]}
            >
              <Text style={styles.stepButtonText}>+</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

export interface DraftAskOption { id: string; label: string; selected?: boolean | undefined }
export interface DraftAskChipsProps { questionId: string; label: string; options: DraftAskOption[]; onSelect: (questionId: string, optionId: string) => void }
export function DraftAskChips({ questionId, label, options, onSelect }: DraftAskChipsProps) {
  return (
    <View style={styles.askBlock} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <Text style={styles.askLabel}>{label.replace(/[?:]+$/, '')}</Text>
      <View style={styles.askOptions}>
        {options.map(option => (
          <Pressable
            key={option.id}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: !!option.selected }}
            onPress={() => { hapticSelection(); onSelect(questionId, option.id); }}
            style={({ pressed }) => [styles.chip, option.selected && styles.chipSelected, pressed && styles.pressed]}
          >
            <Text style={[styles.chipLabel, option.selected && styles.chipLabelSelected]}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export interface MealDraftPanelProps {
  mealLabel: string;
  draftEnergyText: string;
  energyUnitLabel?: string | undefined;
  isEstimated?: boolean | undefined;
  loggedEnergyText?: string | undefined;
  photoUri?: string | null | undefined;
  itemCount: number;
  onConfirmAll: () => void;
  onDismissAll: () => void;
  confirming?: boolean | undefined;
  savingMeal?: boolean | undefined;
  onSaveAsMeal?: ((name: string) => void) | undefined;
  children?: ReactNode | undefined;
}
export function MealDraftPanel({
  mealLabel,
  draftEnergyText,
  energyUnitLabel = 'kcal',
  isEstimated = false,
  loggedEnergyText = '—',
  photoUri,
  itemCount,
  onConfirmAll,
  onDismissAll,
  confirming,
  savingMeal,
  onSaveAsMeal,
  children,
}: MealDraftPanelProps) {
  const [naming, setNaming] = useState(false);
  const [mealName, setMealName] = useState('');
  const [showEstimateNotice, setShowEstimateNotice] = useState(true);
  const busy = confirming || savingMeal;
  return (
    <View>
      <View style={styles.panelHead}>
        <View style={styles.node}><DoopIcon name={mealDaypartGlyph(mealLabel)} size={27} color={colors.ink} /></View>
        <Text numberOfLines={1} style={styles.mealName}>{mealLabel}</Text>
        <Text style={styles.loggedEnergy}>{loggedEnergyText}</Text>
        <View style={styles.deltaPill}>
          <Text accessibilityLabel={`Draft total ${draftEnergyText} ${energyUnitLabel}`} style={styles.deltaText}>+{draftEnergyText}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <View style={styles.cardTop}>
          <View style={styles.cardTag}>
            <DoopIcon name="sparkle" size={13} color={colors.accent} />
            <Text style={styles.cardTagText}>AI Draft</Text>
          </View>
          <View style={styles.cardActions}>
            {onSaveAsMeal && (
              <Pressable accessibilityRole="button" accessibilityLabel="Save this set as a meal"
                accessibilityState={{ expanded: naming }} disabled={busy} onPress={() => setNaming(value => !value)}
                style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}>
                <DoopIcon name="pin" size={16} color={naming ? colors.accent : colors.muted} />
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Discard draft"
              disabled={busy}
              onPress={() => { hapticWarning(); onDismissAll(); }}
              style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}
            >
              <DoopIcon name="close" size={15} color={colors.muted} />
            </Pressable>
          </View>
        </View>

        {isEstimated && showEstimateNotice && (
          <View style={styles.noticeRow}>
            <Text style={[styles.estTag, styles.noticeText]}>Estimates can be wrong. They do not constitute medical advice.</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Dismiss estimate notice" onPress={() => setShowEstimateNotice(false)} style={styles.dismissButton}>
              <DoopIcon name="close" size={12} color={colors.muted} />
            </Pressable>
          </View>
        )}
        {photoUri && (
          <View style={styles.photoRow}>
            <Image source={{ uri: photoUri }} accessibilityLabel={`Attached photo for ${mealLabel}`} style={styles.photo} />
            <Text style={styles.estTag}>{mealLabel} · photo</Text>
          </View>
        )}

        {children}

        {naming && onSaveAsMeal && (
          <View style={styles.saveForm}>
            <Input label="Saved meal name" value={mealName} onChangeText={setMealName} editable={!busy} placeholder="My usual lunch" />
            <Button label={savingMeal ? 'Saving…' : 'Save reviewed meal'} quiet disabled={busy || !mealName.trim() || itemCount === 0}
              onPress={() => onSaveAsMeal(mealName.trim())} />
          </View>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Add to ${mealLabel}, ${draftEnergyText} ${energyUnitLabel}`}
          accessibilityState={{ disabled: !!busy || itemCount === 0, busy: !!confirming }}
          disabled={busy || itemCount === 0}
          onPress={() => { hapticSuccess(); onConfirmAll(); }}
          style={({ pressed }) => [styles.cta, (busy || itemCount === 0) && styles.disabled, pressed && styles.pressed]}
        >
          <Text style={styles.ctaLabel}>
            {confirming ? 'Adding…' : `Add to ${mealLabel} · ${isEstimated ? '~' : ''}${draftEnergyText} ${energyUnitLabel}`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export interface AIFailedCardProps {
  mealLabel?: string | undefined;
  reasonText: string;
  onRetry?: (() => void) | undefined;
  onSearchInstead: () => void;
  onQuickAdd: () => void;
  onDismiss?: (() => void) | undefined;
}
export function AIFailedCard({ mealLabel, reasonText, onRetry, onSearchInstead, onQuickAdd, onDismiss }: AIFailedCardProps) {
  return <View style={styles.failed}>
    <View style={styles.failedHead}><DoopIcon name="sparkle" size={17} color={colors.accent} /><Text style={styles.failedLabel}>{mealLabel ? `${mealLabel} · ` : ''}Draft not ready</Text>{onDismiss && <Pressable accessibilityRole="button" accessibilityLabel="Dismiss AI notice" onPress={onDismiss} style={styles.dismissButton}><DoopIcon name="close" size={14} color={colors.muted} /></Pressable>}</View>
    <Text style={styles.reason}>{reasonText}</Text>
    <View style={ui.wrap}>{onRetry && <Button label="Retry" quiet onPress={onRetry} />}<Button label="Search instead" quiet onPress={onSearchInstead} /><Button label="Quick add" quiet onPress={onQuickAdd} /></View>
  </View>;
}

const styles = StyleSheet.create({
  sparkleRow: { height: 44, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(122,162,247,0.38)', backgroundColor: 'rgba(122,162,247,0.09)' },
  sparkleSummary: { ...fontFace('semibold'), flex: 1, color: colors.ink, fontSize: 13 },
  sparkleEnd: { ...fontFace('bold'), color: colors.accent, fontSize: 11 },

  panelHead: { height: 68, flexDirection: 'row', alignItems: 'center', gap: 8 },
  node: { width: 40, height: 40, borderRadius: radius.r20, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.well, justifyContent: 'center', alignItems: 'center', marginRight: 4 },
  mealName: { ...fontFace('semibold'), fontSize: 16, color: colors.ink, flex: 1, minWidth: 0 },
  loggedEnergy: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], fontSize: 24, color: colors.ink, letterSpacing: -0.48 },
  deltaPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: 'rgba(122,162,247,0.16)' },
  deltaText: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], fontSize: 12, color: colors.accent },

  card: { backgroundColor: colors.surface, borderWidth: 1, borderColor: 'rgba(122,162,247,0.34)', borderRadius: 18, padding: 14, gap: 12, marginTop: 2, marginBottom: 14 },
  cardTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cardActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  cardTag: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  cardTagText: { ...fontFace('bold'), fontSize: 11, color: colors.accent, letterSpacing: 0.2 },
  dismissButton: { width: 32, height: 32, borderRadius: 10, justifyContent: 'center', alignItems: 'center', marginRight: -4 },
  noticeRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  noticeText: { flex: 1 },
  saveForm: { gap: 8 },

  photoRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  photo: { width: 44, height: 44, borderRadius: 10, borderWidth: 1, borderColor: colors.border },

  itemCard: { backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.hairline, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 11, gap: 10 },
  itemCardEditing: { borderColor: 'rgba(122,162,247,0.55)' },
  itemRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  itemCopy: { flex: 1, minWidth: 0, gap: 6 },
  name: { ...fontFace('semibold'), color: colors.ink, fontSize: 14, lineHeight: 19 },
  subRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  qtyPill: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 26, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  qtyPillOpen: { borderColor: colors.accent },
  qtyPillText: { ...fontFace('semibold'), fontVariant: [...tabularNums.fontVariant], fontSize: 12, color: colors.ink },
  qtyPillTextOpen: { color: colors.accent },
  chevronOpen: { transform: [{ rotate: '180deg' }] },
  estTag: { ...fontFace('medium'), fontSize: 11, color: colors.muted, opacity: 0.72 },
  itemRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  itemEnergy: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], color: colors.ink, fontSize: 16, letterSpacing: -0.2 },
  tilde: { ...fontFace('medium'), color: colors.muted, opacity: 0.65 },
  energyUnit: { ...fontFace('medium'), fontSize: 11, color: colors.muted, opacity: 0.7 },
  removeButton: { width: 28, height: 28, borderRadius: 8, justifyContent: 'center', alignItems: 'center' },

  portionDrawer: { paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.hairline, gap: 8 },
  presetRow: { flexDirection: 'row', gap: 6 },
  presetChip: { flex: 1, height: 34, borderRadius: 10, borderWidth: 1, borderColor: colors.hairline, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  presetChipSelected: { borderColor: colors.accent, backgroundColor: 'rgba(122,162,247,0.16)' },
  presetText: { ...fontFace('semibold'), fontVariant: [...tabularNums.fontVariant], fontSize: 12, color: colors.muted },
  presetTextSelected: { color: colors.accent },
  stepperRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepButton: { width: 38, height: 36, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  stepButtonText: { ...fontFace('semibold'), fontSize: 17, color: colors.ink, lineHeight: 20 },
  qtyInputWrap: { flex: 1, height: 36, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.ground, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, gap: 4 },
  qtyInput: { ...fontFace('semibold'), fontVariant: [...tabularNums.fontVariant], flex: 1, color: colors.ink, fontSize: 13, textAlign: 'center', paddingVertical: 0 },
  qtyInputUnit: { ...fontFace('medium'), fontSize: 12, color: colors.muted },

  askBlock: { gap: 6 },
  askLabel: { ...fontFace('semibold'), color: colors.muted, fontSize: 11, opacity: 0.8, paddingLeft: 2 },
  askOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { minHeight: 34, paddingHorizontal: 13, borderRadius: 999, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.raised, justifyContent: 'center', alignItems: 'center' },
  chipSelected: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipLabel: { ...fontFace('semibold'), fontSize: 12, color: colors.muted },
  chipLabelSelected: { color: colors.onAccent },

  cta: { height: 48, borderRadius: 14, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  ctaLabel: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], fontSize: 14, color: colors.onAccent, letterSpacing: -0.1 },

  failed: { gap: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, borderRadius: 16, padding: 14, marginVertical: 8 },
  failedHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  failedLabel: { ...fontFace('semibold'), color: colors.ink, fontSize: 13, flex: 1 },
  reason: { ...fontFace('medium'), color: colors.muted, fontSize: 12 },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.72 },
});
