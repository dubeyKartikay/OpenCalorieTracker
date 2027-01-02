/**
 * Capture-surface cards for Wave 5C.
 *
 * Presentational only: barcode, custom-food, draft and ChatGPT settings cards
 * take plain props, render with the Doop Tokyo Night tokens, and leave all
 * persistence and AI wiring to the screens that mount them.
 */
export { AICaptureLoadingCard, AIFailedCard, DraftAskChips, MealDraftPanel, SparklePromptRow } from './DraftCards';
export type {
  AICaptureLoadingCardProps,
  AIFailedCardProps,
  DraftAskChipsProps,
  DraftAskOption,
  MealDraftPanelProps,
  SparklePromptRowProps,
} from './DraftCards';

export {
  BarcodeFoundCard,
  BarcodeNotFoundCard,
  BarSeg,
  CustomFoodFormCard,
  SegmentedSwitch,
} from './BarcodeCards';
export type {
  BarcodeFoundCardProps,
  BarcodeNotFoundCardProps,
  BarcodePortion,
  BarSegProps,
  CustomFoodBasis,
  CustomFoodFormCardProps,
  CustomFoodFormValues,
  SegmentedSwitchOption,
  SegmentedSwitchProps,
} from './BarcodeCards';

export { ChatGPTConnectionCard } from './ChatGPTCards';
export type { AIModelChoice, ChatGPTConnectionCardProps } from './ChatGPTCards';
export { pickMealImage } from './PhotoPicker';
export type { PickedMealImage } from './PhotoPicker';
export {
  consumePendingMealInput,
  consumePendingMealNotice,
  setPendingMealInput,
  setPendingMealNotice,
  subscribePendingMealInput,
} from './pendingMealInput';
export type { PendingMealInput } from './pendingMealInput';
export { SharedPhotoIntakeBridge } from './SharedPhotoIntakeBridge';
export { mergeDictatedTranscript, useVoiceDictation, VoiceDock, VoiceMicRing } from './VoiceDock';
export type { UseVoiceDictationOptions, VoiceDictationController, VoiceDockProps, VoiceMicRingProps } from './VoiceDock';
export { LocalFoodSearchPager, MealComposerField, MealComposerFooter, MealComposerStage, useMealInlineComposer, useScrollAboveKeyboard, useScrollNodeIntoView, useScrollToMealComposer } from './MealInlineComposer';
export type { LocalFoodSearchPagerProps, MealComposerStageProps, MealInlineComposerController, UseMealInlineComposerOptions } from './MealInlineComposer';
export { isDraftForMeal, MealActiveDraftBlock, MealDraftAuxBlock } from './MealDraftSection';
export type { MealActiveDraftBlockProps, MealDraftAuxBlockProps } from './MealDraftSection';
export { CUSTOM_FOOD_BASIS_OPTIONS, customFoodNutrientFields, parseCustomFoodNutrients, parseNonNegativeNumber } from './customFoodForm';
export type { CustomFoodNutrientInputs, CustomFoodNutrientKey } from './customFoodForm';
