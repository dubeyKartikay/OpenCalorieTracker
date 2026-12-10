export { AISection } from './AISection';
export { BottomThumbDock } from './BottomThumbDock';
export type { BottomThumbDockProps } from './BottomThumbDock';
export { CalorieTickRuler } from './CalorieTickRuler';
export type { CalorieTickRulerProps } from './CalorieTickRuler';
export { DataSection } from './DataSection';
export type { DataSectionProps } from './DataSection';
export { PacksSection } from './PacksSection';
export type { PacksSectionProps } from './PacksSection';
export { TargetsSection } from './TargetsSection';
export type { TargetsSectionProps } from './TargetsSection';
export { UnitsSection } from './UnitsSection';
export type { UnitsSectionProps } from './UnitsSection';
export { useChatGPTController } from './useChatGPTController';
export {
  computeDeltaBand,
  computeGuidedBounds,
  computeMacroBreakdown,
  computeMifflinMaintenance,
  computePackBarRatio,
  computePackLadderStats,
  computeRulerRange,
  DEFAULT_RULER_MAX_KCAL,
  DEFAULT_RULER_MIN_KCAL,
  deriveGoalModeFromTarget,
  describeManualPolicyNotice,
  formatCompactCount,
  formatDeltaPace,
  formatThumbPace,
  hostLabel,
  KCAL_PER_KG,
  kcalToRatio,
  KG_TO_LB,
  MAINTAIN_TOLERANCE_KCAL,
  moveListItem,
  nextMealSlotName,
  normalizeSectionParamKey,
  nudgeMacroGrams,
  ratioToSnappedKcal,
  resolveSettingsSection,
  RULER_FLOOR_KCAL,
  RULER_STEP_KCAL,
  RULER_TDEE_SNAP_KCAL,
  SETTINGS_DOCK_ITEMS,
  snapKcalToStep,
  validateMealSections,
} from './settingsMath';
export type {
  DeltaBand,
  DeltaBandTone,
  DeltaPaceSummary,
  GuidedRulerBounds,
  MacroBreakdown,
  MealSectionsValidation,
  PaceTone,
  PackLadderSummary,
  RulerRange,
  SettingsDockItem,
  SettingsSection,
  TargetPolicyLike,
  ThumbPaceBadge,
} from './settingsMath';
