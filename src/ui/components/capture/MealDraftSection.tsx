import { useLayoutEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { router } from 'expo-router';
import { useAction, useActiveDraft, useAIStatus, useAppRuntime, usePreferences } from '../../../app/AppRuntimeContext';
import { MEALS, mealsForDay } from '../../../app/controller';
import { suggestMealName, sumNutrients, type DiaryEntrySnapshot, type OfflinePhotoDraft, type Quantity } from '../../../domain';
import { foodPackSource } from '../../foodLabels';
import { hapticSuccess } from '../../haptics';
import { colors, fontFace, radius } from '../../tokens';
import { Button, energyValue, ErrorMessage, number, ui } from '../primitives';
import { RecIngredientRow } from '../recipes/MealParts';
import { useRetainedLiveCapture } from './DraftActivity';
import { AICaptureLoadingCard, AIFailedCard, DraftAskChips, MealDraftPanel } from './DraftCards';
import { buildRangePresets, formatExpandedCertaintyLine } from './draftLayoutMath';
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
  embedded?: boolean;
  onEdit?: () => void;
  onMealChanged?: ((meal: string) => void) | undefined;
  onClosed?: (() => void) | undefined;
  onSavedAsMeal: (name: string) => void;
}

/** Shared MealDraftPanel renderer for both Today and History tabs. */
export function MealActiveDraftBlock({
  meal,
  date,
  entries,
  energyUnit,
  blocked,
  embedded,
  onEdit,
  onMealChanged,
  onClosed,
  onSavedAsMeal,
}: MealActiveDraftBlockProps) {
  const activeDraft = useActiveDraft();
  const preferences = usePreferences();
  const saveMeal = useAction();
  const [confirming, setConfirming] = useState(false);
  const draft = activeDraft.draft;
  if (!draft || !isDraftForMeal(draft, meal, date)) return null;
  if (!embedded && activeDraft.isAuxSettling(meal, date)) return null;
  const availableMeals = mealsForDay(
    preferences.value?.mealSections ?? [...MEALS],
    entries,
    [meal, draft.proposal.requested_meal],
  );
  const switchedFromMeal = draft.proposal.requested_meal && draft.proposal.requested_meal !== meal
    ? draft.proposal.requested_meal
    : undefined;

  const draftError = activeDraft.actionError
    && activeDraft.actionError.operation === 'draft'
    && activeDraft.actionError.meal === meal
    && activeDraft.actionError.date === date
    ? activeDraft.actionError.code === 'malformed_output'
      ? 'Couldn’t apply that edit. Draft unchanged.'
      : activeDraft.actionError.message
    : null;

  const photoUri = draft.imageDataUrl ?? null;

  const hasEstimatedItem = draft.proposal.items.some(
    item => item.portion_certainty === 'estimated' || item.provenance_kind === 'ai_estimate',
  );
  const controlsDisabled = blocked || saveMeal.busy || confirming;
  const canRemoveItems = !controlsDisabled && draft.proposal.items.length > 1;
  const { items, answers, clarifying_questions: questions } = draft.proposal;
  const draftKey = `${draft.date}:${draft.meal}:${items.map(item => `${item.food.id}:${item.food.name}`).join('|')}`;

  return (
    <MealDraftPanel
      embedded={embedded}
      onEdit={onEdit}
      key={draftKey}
      mealLabel={meal}
      revision={draft.turns.length}
      previousKcal={draft.before?.totals.nutrients?.kcal ?? null}
      switchedFromMeal={switchedFromMeal}
      availableMeals={availableMeals}
      onChangeMeal={nextMeal => {
        activeDraft.setMeal(nextMeal);
        onMealChanged?.(nextMeal);
      }}
      title={suggestMealName(items)}
      loggedEnergyText={entries.length ? `${number(energyValue(sumNutrients(entries).nutrients?.kcal, energyUnit))} ${energyUnit}` : undefined}
      nutrients={draft.proposal.totals.nutrients}
      energyUnit={energyUnit}
      isEstimated={hasEstimatedItem}
      photoUri={photoUri}
      itemCount={items.length}
      blocked={blocked}
      confirming={confirming}
      savingMeal={saveMeal.busy}
      error={saveMeal.error ?? draftError}
      questions={questions.length > 0 ? (
        <View style={styles.questions}>
          {questions.map(question => (
            <DraftAskChips
              key={question.id}
              questionId={question.id}
              label={question.label}
              disabled={controlsDisabled}
              options={question.options.map(option => ({
                id: option.id,
                label: option.label,
                selected: answers[question.id] === option.id,
              }))}
              onSelect={(questionId, optionId) => void activeDraft.answerQuestion(questionId, optionId)}
            />
          ))}
        </View>
      ) : null}
      onSaveAsMeal={async name => {
        let ok = false;
        await saveMeal.run(async () => {
          const saved = await activeDraft.saveAsMeal(name);
          if (!saved) return;
          onSavedAsMeal(saved.name);
          ok = true;
        });
        return ok;
      }}
      onConfirmAll={() => {
        setConfirming(true);
        void activeDraft.confirmAll().then(confirmed => {
          if (confirmed?.length) { hapticSuccess(); onClosed?.(); }
        }).finally(() => setConfirming(false));
      }}
      onDismissAll={() => { activeDraft.discard(); onClosed?.(); }}
    >
      {items.map((item, itemIndex) => {
        const changeQuantity = (quantity: Quantity) => activeDraft.updateItemQuantity(itemIndex, quantity);
        const estimatedPortion = item.portion_certainty === 'estimated';
        const estimatedFood = item.provenance_kind === 'ai_estimate';
        const previous = draft.before?.items.find(old =>
          old.food.id === item.food.id && old.food.source_pack_id === item.food.source_pack_id);
        const tag = draft.proposal.manual_quantities?.[itemIndex]
          ? 'manual'
          : !draft.before
            ? undefined
            : !previous
              ? 'new'
              : previous.quantity.amount !== item.quantity.amount || previous.quantity.unit !== item.quantity.unit
                ? 'updated'
                : undefined;
        const range = estimatedPortion ? item.estimate_range : null;
        const presets = range && item.quantity.unit.toLowerCase() === 'g' ? buildRangePresets(range) : [];
        return (
          <RecIngredientRow
            key={`${itemIndex}:${item.food.source_pack_id ?? 'user'}:${item.food.id}`}
            ingredient={item}
            energyUnit={energyUnit}
            disabled={controlsDisabled}
            review={{
              quickEdit: embedded,
              tag,
              source: estimatedFood ? 'AI estimate' : foodPackSource(item.food, item.sourceLabel),
              kcal: item.nutrients.kcal,
              estimated: estimatedPortion || estimatedFood,
              estimatedPortion,
              glyph: item.food_form === 'prepared_drink' ? 'cup' : undefined,
              details: (
                <View style={styles.ingredientDetails}>
                  <Text style={ui.muted}>
                    {formatExpandedCertaintyLine({
                      sourceLabel: foodPackSource(item.food, item.sourceLabel) || 'Food pack',
                      isEstimatedSource: estimatedFood,
                      portionCertainty: item.portion_certainty,
                      estimateRangeGrams: range,
                    })}
                  </Text>
                  {item.assumption_note && <Text style={ui.muted}>{item.assumption_note}</Text>}
                  {presets.length > 1 && (
                    <DraftAskChips
                      questionId={`portion-${itemIndex}`}
                      label="Estimated portions"
                      disabled={controlsDisabled}
                      options={presets.map(grams => ({
                        id: String(grams),
                        label: `${number(grams)} g`,
                        selected: Math.abs(item.quantity.amount - grams) < 0.5,
                      }))}
                      onSelect={(_, grams) => changeQuantity({ amount: Number(grams), unit: 'g' })}
                    />
                  )}
                </View>
              ),
            }}
            onChange={next => changeQuantity(next.quantity)}
            onRemove={canRemoveItems ? () => activeDraft.removeItem(String(itemIndex)) : undefined}
          />
        );
      })}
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
  const reduced = useReducedMotion();

  const captureError = activeDraft.actionError
    && activeDraft.actionError.operation === 'capture'
    && activeDraft.actionError.meal === meal
    && activeDraft.actionError.date === date
    ? activeDraft.actionError
    : null;
  const retryInput = activeDraft.lastCapture?.meal === meal && activeDraft.lastCapture?.date === date
    ? activeDraft.lastCapture
    : null;
  const canRetryCapture = Boolean(retryInput) && captureError?.code !== 'plan_ineligible';
  const photos = (offlinePhotos ?? []).filter(saved => saved.meal === meal && saved.date === date);
  const busy = blocked || action.busy;
  const capturingHere = activeDraft.capturing
    && activeDraft.capturing.meal === meal
    && activeDraft.capturing.date === date
    && composer.fieldMeal !== meal
    ? activeDraft.capturing
    : null;
  const { live, finishing, matchedOutcome, release } = useRetainedLiveCapture({
    capture: capturingHere,
    outcome: composer.fieldMeal !== meal ? activeDraft.lastCaptureOutcome : null,
    reduced,
  });
  const { beginAuxSettling, endAuxSettling } = activeDraft;
  const liveStarted = live?.started ?? null;
  const settledTargetMeal = matchedOutcome?.meal ?? null;
  useLayoutEffect(() => {
    if (liveStarted === null) return;
    beginAuxSettling(meal, date);
    if (settledTargetMeal && settledTargetMeal !== meal) {
      beginAuxSettling(settledTargetMeal, date);
    }
    return () => {
      endAuxSettling(meal, date);
      if (settledTargetMeal && settledTargetMeal !== meal) {
        endAuxSettling(settledTargetMeal, date);
      }
    };
  }, [beginAuxSettling, date, endAuxSettling, liveStarted, meal, settledTargetMeal]);

  return (
    <>
      {live ? (
        <AICaptureLoadingCard
          key={live.started}
          unit={composer.unit}
          capture={live}
          onCancel={finishing ? undefined : activeDraft.cancelCapture}
          onFinished={finishing ? release : undefined}
        />
      ) : null}
      {!live && captureError ? (
        <AIFailedCard
          mealLabel={meal}
          reasonText={captureError.message}
          {...(canRetryCapture && retryInput ? { onRetry: () => composer.capture(retryInput) } : {})}
          onSearchInstead={() => composer.openField(meal)}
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
                  await activeDraft.capture({
                    text: saved.note,
                    imageDataUrl: saved.image_data_url,
                    meal: saved.meal,
                    date: saved.date,
                    sourcePhotoDraftId: saved.id,
                  });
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
  questions: { backgroundColor: colors.raised, borderRadius: radius.r12, padding: 10, gap: 10 },
  ingredientDetails: { gap: 6, paddingVertical: 4 },
});
