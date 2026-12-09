export interface BundledPackSpec {
  readonly packId: string;
  readonly priority: number;
  readonly webPath: string;
}

/**
 * Thin-app distribution ships no bundled default food packs; users download only the
 * regional/restaurant packs they need from the remote catalog in Settings -> Food databases.
 */
export const DEFAULT_BUNDLED_PACKS: readonly BundledPackSpec[] = [];

/** Legacy starter pack retired in favor of on-demand remote packs; removed on upgrade. */
export const DEPRECATED_STARTER_PACK_ID = 'usda-fdc-starter';
