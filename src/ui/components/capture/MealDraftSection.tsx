import { Image, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useAction, useActiveDraft, useAIStatus, useAppRuntime } from '../../../app/AppRuntimeContext';
import { sumNutrients, type DiaryEntrySnapshot, type OfflinePhotoDraft } from '../../../domain';
import { colors, fontFace, macroColors, radius, tabularNums } from '../../tokens';
import { Button, energyValue, ErrorMessage, number, ui } from '../primitives';
import { AIFailedCard, DraftAskChips, DraftItemCard, MealDraftPanel } from './DraftCards';
import type { MealInlineComposerController } from './MealInlineComposer';

export function isDraftForMeal(
  draft: ReturnType<typeof useActiveDraft>['draft'],
  meal: string,
  date: string,
): boolean {
  return Boolean(draft && draft.meal === meal && draft.date === date);
}

export interface MealActiveDraftBlockProps {
  meal: string;
  date: string;
  entries: DiaryEntrySnapshot[];
  energyUnit: 'kcal' | 'kJ';
  blocked: boolean;
  onConfirmed?: ((meal: string) => void) | undefined;
  onSavedAsMeal: (name: string) => void;
}

function compactOptionLabel(label: string, effectKind: string): string {
  const trimmed = label.trim();
  if (effectKind === 'none' && /^not\s+sure\b/i.test(trimmed)) return 'Default';
  return trimmed;
}

/** Shared MealDraftPanel renderer for both Today and History tabs. */
export function MealActiveDraftBlock({
  meal,
  date,
  entries,
  energyUnit,
  blocked,
  onConfirmed,
  onSavedAsMeal,
}: MealActiveDraftBlockProps) {
  const activeDraft = useActiveDraft();
  const saveMeal = useAction();
  const draft = activeDraft.draft;
  if (!draft || !isDraftForMeal(draft, meal, date)) return null;

  const draftError = activeDraft.actionError
    && activeDraft.actionError.operation === 'draft'
    && activeDraft.actionError.meal === meal
    && activeDraft.actionError.date === date
    ? activeDraft.actionError.message
    : null;

  const photoUri = activeDraft.photoUri
    ?? (activeDraft.lastCapture?.meal === meal && activeDraft.lastCapture?.date === date ? activeDraft.lastCapture.imageDataUrl : null);

  const hasEstimatedItem = draft.proposal.items.some(
    item => item.portion_certainty === 'estimated' || item.provenance_kind === 'ai_estimate',
  );
  const canRemoveItems = !blocked && draft.proposal.items.length > 1;

  return (
    <MealDraftPanel
      mealLabel={meal}
      loggedEnergyText={entries.length ? number(energyValue(sumNutrients(entries).nutrients?.kcal, energyUnit)) : '—'}
      draftEnergyText={number(energyValue(draft.proposal.totals.nutrients?.kcal, energyUnit))}
      energyUnitLabel={energyUnit}
      isEstimated={hasEstimatedItem}
      photoUri={photoUri}
      itemCount={draft.proposal.items.length}
      confirming={blocked}
      savingMeal={saveMeal.busy}
      onSaveAsMeal={name => void saveMeal.run(async () => {
        const saved = await activeDraft.saveAsMeal(name);
        onSavedAsMeal(saved.name);
      })}
      onConfirmAll={() => {
        void activeDraft.confirmAll().then(confirmed => {
          if (confirmed) onConfirmed?.(meal);
        });
      }}
      onDismissAll={() => activeDraft.discard()}
    >
      <View style={styles.itemsList}>
        {draft.proposal.items.map((item, itemIndex) => {
          const rangeGrams = item.estimate_range ?? draft.proposal.base_items[itemIndex]?.estimate_range ?? null;
          return (
            <DraftItemCard
              key={`${itemIndex}:${item.food.id}`}
              name={item.food.name}
              sourceLabel={item.sourceLabel}
              isEstimatedSource={item.provenance_kind === 'ai_estimate'}
              portionText={`${number(item.quantity.amount, 2)} ${item.quantity.unit}`}
              portionCertainty={item.portion_certainty}
              estimateRangeGrams={rangeGrams ? { min_g: rangeGrams.min_g, max_g: rangeGrams.max_g } : null}
              energyText={number(energyValue(item.nutrients.kcal, energyUnit))}
              energyUnitLabel={energyUnit}
              currentAmount={item.quantity.amount}
              currentUnit={item.quantity.unit}
              {...(canRemoveItems ? { onRemove: () => activeDraft.removeItem(String(itemIndex)) } : {})}
              {...(!blocked ? {
                onChangeAmount: (amount: number) => activeDraft.updateItemQuantity(itemIndex, { ...item.quantity, amount }),
              } : {})}
            />
          );
        })}
      </View>

      {draft.proposal.clarifying_questions.slice(0, 2).map(question => (
        <DraftAskChips
          key={question.id}
          questionId={question.id}
          label={question.label}
          options={question.options.map(option => ({
            id: option.id,
            label: compactOptionLabel(option.label, option.effect.kind),
            selected: draft.proposal.answers[question.id] === option.id,
          }))}
          onSelect={(questionId, optionId) => {
            if (!blocked) void activeDraft.answerQuestion(questionId, optionId);
          }}
        />
      ))}

      <View style={styles.macroSummary}>
        {([
          ['P', draft.proposal.totals.nutrients?.protein_g, macroColors.protein],
          ['C', draft.proposal.totals.nutrients?.carbs_g, macroColors.carbs],
          ['F', draft.proposal.totals.nutrients?.fat_g, macroColors.fat],
          ['Fiber', draft.proposal.totals.nutrients?.fiber_g, colors.muted],
        ] as const).map(([label, value, color]) => (
          <View key={label} style={styles.macroPill}>
            <View style={[styles.macroDot, { backgroundColor: color }]} />
            <Text style={styles.macroValue}>{value != null ? `${number(value)}g` : '—'}</Text>
            <Text style={styles.macroLabel}>{label}</Text>
          </View>
        ))}
        {draft.proposal.totals.unknownCount.fiber_g > 0 && (
          <Text style={styles.resultMeta}>{draft.proposal.totals.unknownCount.fiber_g} with unknown fiber</Text>
        )}
      </View>

      <ErrorMessage message={saveMeal.error ?? draftError} />
    </MealDraftPanel>
  );
}

export interface MealDraftAuxBlockProps {
  meal: string;
  date: string;
  blocked: boolean;
  composer: MealInlineComposerController;
  offlinePhotos: OfflinePhotoDraft[] | undefined;
}

/** Shared AI failure retry card + offline saved photo drafts for a meal/date slot. */
export function MealDraftAuxBlock({ meal, date, blocked, composer, offlinePhotos }: MealDraftAuxBlockProps) {
  const { controller } = useAppRuntime();
  const ai = useAIStatus();
  const activeDraft = useActiveDraft();
  const action = useAction();

  const captureError = activeDraft.actionError
    && activeDraft.actionError.operation === 'capture'
    && activeDraft.actionError.meal === meal
    && activeDraft.actionError.date === date
    ? activeDraft.actionError.message
    : null;
  const retryInput = activeDraft.lastCapture?.meal === meal && activeDraft.lastCapture?.date === date
    ? activeDraft.lastCapture
    : null;
  const photos = (offlinePhotos ?? []).filter(saved => saved.meal === meal && saved.date === date);
  const busy = blocked || action.busy;

  return (
    <>
      {captureError ? (
        <AIFailedCard
          mealLabel={meal}
          reasonText={captureError}
          {...(retryInput ? { onRetry: () => composer.capture(retryInput) } : {})}
          onSearchInstead={() => composer.openField(meal)}
          onQuickAdd={() => composer.openField(meal, true)}
          onDismiss={activeDraft.clearError}
        />
      ) : null}
      {photos.map(saved => (
        <View key={saved.id} style={styles.offlineDraft}>
          <View style={styles.attachment}>
            <Image source={{ uri: saved.image_data_url }} accessibilityLabel={`Saved photo for ${saved.meal}`} style={styles.photo} />
            <View style={styles.resultCopy}>
              <Text style={styles.resultName}>{meal} · photo draft</Text>
              <Text style={styles.resultMeta}>{saved.note || 'Saved on this device'}</Text>
            </View>
          </View>
          <View style={ui.wrap}>
            <Button
              label="Analyze now"
              quiet
              disabled={busy || ai.loading || !ai.value}
              onPress={() => {
                if (ai.value?.mode === 'disconnected' || !ai.value?.consentAccepted) {
                  router.push('/chatgpt');
                  return;
                }
                void action.run(async () => {
                  const analyzed = await activeDraft.capture({
                    text: saved.note,
                    imageDataUrl: saved.image_data_url,
                    meal: saved.meal,
                    date: saved.date,
                  });
                  if (analyzed) await controller.deleteOfflinePhotoDraft(saved.id);
                });
              }}
            />
            <Button
              label="Discard"
              quiet
              disabled={busy}
              onPress={() => void action.run(() => controller.deleteOfflinePhotoDraft(saved.id))}
            />
          </View>
        </View>
      ))}
      <ErrorMessage message={action.error} />
    </>
  );
}

const styles = StyleSheet.create({
  resultCopy: { flex: 1, minWidth: 0, gap: 2, paddingVertical: 6 },
  resultName: { ...fontFace('semibold'), color: colors.ink, fontSize: 14 },
  resultMeta: { ...fontFace('medium'), color: colors.muted, fontSize: 11 },
  attachment: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  photo: { width: 48, height: 48, borderRadius: radius.r12, borderWidth: 1, borderColor: colors.border },
  offlineDraft: { borderWidth: 1, borderStyle: 'dashed', borderColor: colors.border, borderRadius: radius.r12, marginVertical: 8, paddingHorizontal: 10 },
  itemsList: { gap: 8 },
  macroSummary: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 2, paddingTop: 2 },
  macroPill: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  macroDot: { width: 6, height: 6, borderRadius: 3 },
  macroValue: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], color: colors.ink, fontSize: 12 },
  macroLabel: { ...fontFace('medium'), color: colors.muted, fontSize: 12, opacity: 0.72 },
});
