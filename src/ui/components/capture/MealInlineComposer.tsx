import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { BackHandler, Dimensions, Image, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { Easing, Extrapolation, interpolate, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle, Line, Path } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import { useAction, useActiveDraft, useAIStatus, useAppRuntime, usePreferences } from '../../../app/AppRuntimeContext';
import { availableUnits, defaultQuantity, MEALS } from '../../../app/controller';
import { calculateNutrition, type DiaryEntrySnapshot, type FoodRecord, type FoodUnit, type Quantity } from '../../../domain';
import { parseCalorieQuery, resolveRequestedPortionForFood, type SearchCandidate } from '../../../catalog';
import { foodKey } from '../../../storage';
import { foodRowLabel, foodSource, packPrompt } from '../../foodLabels';
import { energy, paginateList } from '../../format';
import { hapticMedium, hapticSelection, hapticSuccess } from '../../haptics';
import { colors, fontFace, radius, SCREEN_GUTTER, tabularNums, useLayoutClass } from '../../tokens';
import { computeResultsPerPage, formatQuantityLabel } from '../customUnitMath';
import { FoodSearchSections, kindOf, useLibrarySharedContext, usePaginatedFoodSearch, withUnits, type FoodAddSubmission } from '../FoodSearch';
import { isCalorieSearchQuery, isStaleQueryResults, reconcileExpandedFoodKey, runSessionGuardedAdd } from '../foodSearchState';
import { computeScrollTargetAboveKeyboard } from '../keyboardScrollMath';
import { RevealPanel } from '../doop/Motion';
import { MealDestinationPills } from '../doop/PortionAndMacro';
import { DoopIcon, inferFoodGlyph, mealDaypartGlyph } from '../DoopIcons';
import { Button, energyValue, ErrorMessage, Muted, number } from '../primitives';
import { hasSettlingSearchReels } from './DraftActivity';
import { hiddenSubtreeProps, SpringPressable } from './DraftMotion';
import { MealConversation } from './MealConversation';
import { COMPACT_PROMPT_HEIGHT, computePromptFieldHeight, EXPANDED_PROMPT_MAX_HEIGHT, shouldExpandPromptField, suggestDraft } from './draftLayoutMath';
import { consumePendingMealInput, consumePendingMealNotice, subscribePendingMealInput } from './pendingMealInput';
import type { PickedMealImage } from './PhotoPicker';
import { useVoiceDictation, VoiceDock, VoiceMicRing } from './VoiceDock';

export interface UseMealInlineComposerOptions {
  date: string;
  returnTab: 'today' | 'history';
  defaultMeal: string;
  onLogged?: (meal: string) => void;
  onNotice?: (message: string) => void;
  onTargetDateChange?: (date: string) => void;
  onExternalOpen?: () => void;
}

export function useMealInlineComposer({
  date,
  returnTab,
  defaultMeal,
  onLogged,
  onNotice,
  onTargetDateChange,
  onExternalOpen,
}: UseMealInlineComposerOptions) {
  const { controller } = useAppRuntime();
  const preferences = usePreferences();
  const action = useAction();
  const ai = useAIStatus();
  const activeDraft = useActiveDraft();
  const reducedMotion = useReducedMotion();

  const [fieldMeal, setFieldMeal] = useState<string | null>(null);
  const fieldMealRef = useRef<string | null>(null);
  const [conversation, setConversation] = useState(false);
  const [description, setDescription] = useState('');
  const [revisionText, setRevisionText] = useState('');
  const descriptionRef = useRef('');
  const revisionTextRef = useRef('');
  const [expandedFoodKey, setExpandedFoodKey] = useState<string | null>(null);
  const [photo, setPhoto] = useState<PickedMealImage | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const pendingAutoDraftRef = useRef<{ text: string; meal: string; date: string; session: number } | null>(null);
  const composerSessionRef = useRef(0);
  const captureRunIdRef = useRef(0);
  const activeCaptureInStageRef = useRef<{ runId: number; revision: boolean } | null>(null);
  const capturingLockRef = useRef(false);
  const voiceTargetRef = useRef<{ session: number; field: 'description' | 'revision' } | null>(null);
  const lastVoiceTextRef = useRef<{ field: 'description' | 'revision'; value: string } | null>(null);
  const [composerSession, setComposerSession] = useState(0);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const dateRef = useRef(date);
  const onNoticeRef = useRef(onNotice);
  const onTargetDateChangeRef = useRef(onTargetDateChange);
  useEffect(() => {
    descriptionRef.current = description;
    revisionTextRef.current = revisionText;
  }, [description, revisionText]);

  useEffect(() => {
    dateRef.current = date;
    onNoticeRef.current = onNotice;
    onTargetDateChangeRef.current = onTargetDateChange;
  }, [date, onNotice, onTargetDateChange]);

  const bumpComposerSession = useCallback(() => {
    setConversation(false);
    revisionTextRef.current = '';
    setRevisionText('');
    pendingAutoDraftRef.current = null;
    captureRunIdRef.current += 1;
    capturingLockRef.current = false;
    activeCaptureInStageRef.current = null;
    voiceTargetRef.current = null;
    lastVoiceTextRef.current = null;
    setVoiceError(null);
    setShareError(null);
    composerSessionRef.current += 1;
    setComposerSession(composerSessionRef.current);
    return composerSessionRef.current;
  }, []);

  const unit = preferences.value?.energyUnit ?? 'kcal';
  const mealSections = useMemo(() => preferences.value?.mealSections ?? [...MEALS], [preferences.value?.mealSections]);
  // Keep the query stable through the outgoing search animation and suspend new lookups while in conversation mode.
  const liveQuery = fieldMeal ? description.trim() : '';
  const searchPaused = !fieldMeal || conversation;
  const calorieQuery = useMemo(
    () => (fieldMeal && !photo ? parseCalorieQuery(description, unit) : null),
    [description, fieldMeal, photo, unit],
  );
  const [exactQueryOverride, setExactQueryOverride] = useState<string | null>(null);
  const disableTypoCorrection = exactQueryOverride !== null && exactQueryOverride === liveQuery;
  const search = usePaginatedFoodSearch(liveQuery, {
    disableTypoCorrection, paused: searchPaused,
    // The keyboard leaves room for only a few rows. Keep the rest behind Show more.
    config: { yoursInitial: 3, databaseInitial: 5, fetchStep: 8 },
  });
  const resetSearch = search.reset;
  const rawStaleQuery = isStaleQueryResults(search.scopeKey, search.key, search.debouncing);
  const rawSearchPending = Boolean(liveQuery) && (rawStaleQuery || (search.loading && !search.loadingMore));
  const [frozenSearchFlags, setFrozenSearchFlags] = useState({ staleQuery: false, searchPending: false });
  if (!searchPaused && (frozenSearchFlags.staleQuery !== rawStaleQuery || frozenSearchFlags.searchPending !== rawSearchPending)) {
    setFrozenSearchFlags({ staleQuery: rawStaleQuery, searchPending: rawSearchPending });
  }
  const staleQuery = searchPaused ? frozenSearchFlags.staleQuery : rawStaleQuery;
  const searchPending = searchPaused ? frozenSearchFlags.searchPending : rawSearchPending;
  const isCalorieSearch = isCalorieSearchQuery(liveQuery, unit);
  const yoursMatches = useMemo(() => (liveQuery ? search.yours : []), [liveQuery, search.yours]);
  const databaseMatches = useMemo(() => (liveQuery ? search.database : []), [liveQuery, search.database]);
  const visibleFoodKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const candidate of yoursMatches.slice(0, search.disclosure.yoursLimit)) keys.add(foodKey(candidate.food));
    for (const candidate of databaseMatches.slice(0, search.disclosure.databaseLimit)) keys.add(foodKey(candidate.food));
    return keys;
  }, [databaseMatches, search.disclosure.databaseLimit, search.disclosure.yoursLimit, yoursMatches]);
  if (!searchPending && expandedFoodKey && !visibleFoodKeys.has(expandedFoodKey)) {
    setExpandedFoodKey(null);
  }
  const activeExpandedFoodKey = useMemo(
    () => reconcileExpandedFoodKey(expandedFoodKey, visibleFoodKeys, staleQuery),
    [expandedFoodKey, staleQuery, visibleFoodKeys],
  );
  const blocked = action.busy || activeDraft.busy;

  const applyDescription = (value: string) => {
    descriptionRef.current = value;
    setDescription(value);
    setExpandedFoodKey(null);
    setShareError(null);
    onNotice?.('');
  };

  const applyRevisionText = (value: string) => {
    revisionTextRef.current = value;
    setRevisionText(value);
    setShareError(null);
    onNotice?.('');
  };

  const voiceSession = useVoiceDictation({
    onText: value => {
      const target = voiceTargetRef.current;
      if (!target || target.session !== composerSessionRef.current) return;
      lastVoiceTextRef.current = { field: target.field, value };
      setVoiceError(null);
      if (target.field === 'revision') {
        applyRevisionText(value);
      } else {
        applyDescription(value);
      }
    },
    onError: message => {
      setVoiceError(message);
      onNotice?.(message);
    },
  });

  const changeDescription = (value: string) => {
    if (
      voiceSession.active
      && (
        value === description
        || (lastVoiceTextRef.current?.field === 'description' && value === lastVoiceTextRef.current.value)
      )
    ) {
      return;
    }
    search.markInput(value.trim());
    pendingAutoDraftRef.current = null;
    setVoiceError(null);
    if (voiceTargetRef.current || voiceSession.active) {
      voiceTargetRef.current = null;
      lastVoiceTextRef.current = null;
      voiceSession.cancel();
    }
    applyDescription(value);
  };

  const changeRevisionText = (value: string) => {
    if (
      voiceSession.active
      && (
        value === revisionText
        || (lastVoiceTextRef.current?.field === 'revision' && value === lastVoiceTextRef.current.value)
      )
    ) {
      return;
    }
    setVoiceError(null);
    if (voiceTargetRef.current || voiceSession.active) {
      voiceTargetRef.current = null;
      lastVoiceTextRef.current = null;
      voiceSession.cancel();
    }
    applyRevisionText(value);
  };

  useEffect(() => {
    if (!voiceSession.active) return;
    inputRef.current?.blur();
    Keyboard.dismiss();
    if (Platform.OS === 'web') return;
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      inputRef.current?.blur();
      Keyboard.dismiss();
    });
    return () => sub.remove();
  }, [voiceSession.active]);

  const cancelVoice = voiceSession.cancel;
  const closeField = useCallback(() => {
    bumpComposerSession();
    cancelVoice();
    fieldMealRef.current = null;
    setFieldMeal(null);
    descriptionRef.current = '';
    setDescription('');
    revisionTextRef.current = '';
    setRevisionText('');
    setExpandedFoodKey(null);
    setPhoto(null);
    resetSearch();
    onNotice?.('');
    Keyboard.dismiss();
  }, [bumpComposerSession, onNotice, resetSearch, cancelVoice]);

  const setMeal = useCallback((nextMeal: string) => {
    const trimmed = nextMeal.trim();
    if (!trimmed || fieldMealRef.current === trimmed) return;
    fieldMealRef.current = trimmed;
    setFieldMeal(trimmed);
  }, []);

  const openField = useCallback((meal = defaultMeal) => {
    bumpComposerSession();
    voiceSession.cancel();
    fieldMealRef.current = meal;
    setFieldMeal(meal);
    descriptionRef.current = '';
    setDescription('');
    revisionTextRef.current = '';
    setRevisionText('');
    setExpandedFoodKey(null);
    setPhoto(null);
    resetSearch();
    onNotice?.('');
    activeDraft.clearError();
  }, [activeDraft, bumpComposerSession, defaultMeal, onNotice, resetSearch, voiceSession]);

  const toggleExpandedFood = useCallback((key: string) => {
    if (blocked || staleQuery) return;
    cancelVoice();
    Keyboard.dismiss();
    setExpandedFoodKey(old => (old === key ? null : key));
  }, [blocked, staleQuery, cancelVoice]);

  const closeExpandedFood = useCallback((key?: string) => {
    setExpandedFoodKey(old => (key === undefined || old === key ? null : old));
  }, []);

  const runAction = action.run;
  const submitFoodAdd = useCallback((input: FoodAddSubmission, forSession?: number) => {
    const activeSession = forSession ?? composerSessionRef.current;
    return runSessionGuardedAdd({
      session: activeSession,
      getCurrentSession: () => composerSessionRef.current,
      runExclusive: task => runAction(task, 50),
      commit: async () => {
        await controller.confirmToMeals(input);
        hapticSuccess();
      },
      onCommitted: () => {
        const primaryMeal = input.meals[0] ?? fieldMealRef.current ?? defaultMeal;
        closeField();
        onLogged?.(primaryMeal);
      },
    });
  }, [runAction, closeField, controller, defaultMeal, onLogged]);

  const capturingHere = Boolean(
    fieldMeal && activeDraft.capturing && activeDraft.capturing.meal === fieldMeal && activeDraft.capturing.date === date,
  );

  const cancelDraftCapture = useCallback(() => {
    const current = activeCaptureInStageRef.current;
    captureRunIdRef.current += 1;
    capturingLockRef.current = false;
    activeCaptureInStageRef.current = null;
    pendingAutoDraftRef.current = null;
    activeDraft.cancelCapture();
    if (current && !current.revision) {
      setConversation(false);
    }
  }, [activeDraft]);

  const exitConversation = useCallback(() => {
    voiceTargetRef.current = null;
    voiceSession.cancel();
    setConversation(false);
  }, [voiceSession]);

  useFocusEffect(useCallback(() => {
    if (!fieldMeal || Platform.OS === 'web') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (capturingHere) cancelDraftCapture();
      else if (blocked) return true;
      else if (conversation) exitConversation();
      else if (activeExpandedFoodKey) {
        hapticSelection();
        closeExpandedFood();
      } else {
        closeField();
      }
      return true;
    });
    return () => sub.remove();
  }, [activeExpandedFoodKey, blocked, cancelDraftCapture, capturingHere, conversation, closeExpandedFood, closeField, exitConversation, fieldMeal]));

  const runDraftCapture = useCallback((
    resolvedInput: Parameters<typeof activeDraft.capture>[0],
    options: { inStage: boolean },
  ) => {
    const hasPayload = Boolean(resolvedInput.text.trim() || resolvedInput.imageDataUrl);
    if (!hasPayload || !ai.value || ai.loading || blocked || capturingLockRef.current) return;
    if (ai.value.mode === 'disconnected' || !ai.value.consentAccepted) {
      router.push('/chatgpt');
      return;
    }
    const runId = ++captureRunIdRef.current;
    capturingLockRef.current = true;
    activeCaptureInStageRef.current = options.inStage ? { runId, revision: Boolean(resolvedInput.revision) } : null;
    const activeSession = composerSessionRef.current;
    voiceTargetRef.current = null;
    voiceSession.cancel();
    closeExpandedFood();
    Keyboard.dismiss();
    activeDraft.clearError();
    if (options.inStage) {
      setConversation(true);
    }
    void activeDraft.capture(resolvedInput).then(proposal => {
      if (composerSessionRef.current !== activeSession || captureRunIdRef.current !== runId) return;
      if (proposal) {
        if (proposal.meal !== fieldMealRef.current) {
          fieldMealRef.current = proposal.meal;
          setFieldMeal(proposal.meal);
        }
        if (resolvedInput.revision) {
          revisionTextRef.current = '';
          setRevisionText('');
          hapticMedium();
        } else if (options.inStage) {
          // Keep `description` intact so returning to Search never requires retyping.
          setPhoto(null);
          hapticMedium();
        } else {
          closeField();
        }
      } else if (options.inStage && !resolvedInput.revision) {
        // If a failed initial draft already queued catalog searches under normal motion,
        // let MealConversation finish spinning those reels before returning to Search.
        const outcome = activeDraft.getLastCaptureOutcome();
        const hasQueuedReels = !reducedMotion
          && hasSettlingSearchReels(outcome)
          && outcome?.meal === resolvedInput.meal
          && outcome?.date === (resolvedInput.date ?? date);
        if (!hasQueuedReels) {
          setConversation(false);
        }
      }
    }).finally(() => {
      if (captureRunIdRef.current === runId) {
        capturingLockRef.current = false;
        activeCaptureInStageRef.current = null;
      }
    });
  }, [activeDraft, ai.loading, ai.value, blocked, closeExpandedFood, closeField, date, reducedMotion, voiceSession]);

  useEffect(() => {
    const pending = pendingAutoDraftRef.current;
    if (!pending) return;
    if (composerSessionRef.current !== pending.session) {
      pendingAutoDraftRef.current = null;
      return;
    }
    if (fieldMeal !== pending.meal || date !== pending.date || ai.loading || blocked) return;
    pendingAutoDraftRef.current = null;
    if (!ai.value || description !== pending.text) return;
    runDraftCapture(
      {
        text: pending.text,
        revision: false,
        meal: pending.meal,
        date: pending.date,
      },
      { inStage: true },
    );
  }, [ai.loading, ai.value, blocked, composerSession, date, description, fieldMeal, runDraftCapture]);

  /** One-tap draft from the top search/multiline field: immediately fires one request for current text/photo. */
  const startDraft = () => {
    const targetMeal = fieldMeal ?? defaultMeal;
    const currentPhoto = photo;
    if (voiceSession.stopping) {
      const activeSession = composerSessionRef.current;
      void voiceSession.waitUntilStopped().then(() => {
        if (composerSessionRef.current !== activeSession) return;
        runDraftCapture(
          {
            text: descriptionRef.current,
            revision: false,
            ...(currentPhoto ? { imageDataUrl: currentPhoto.imageDataUrl } : {}),
            meal: targetMeal,
            date,
          },
          { inStage: true },
        );
      });
      return;
    }
    runDraftCapture(
      {
        text: description,
        revision: false,
        ...(currentPhoto ? { imageDataUrl: currentPhoto.imageDataUrl } : {}),
        meal: targetMeal,
        date,
      },
      { inStage: true },
    );
  };

  /** Follow-up revision from an active draft card: preserves untouched items and manual edits. */
  const reviseDraft = () => {
    const hasActiveDraft = !photo && activeDraft.draft?.meal === fieldMeal && activeDraft.draft?.date === date;
    if (!hasActiveDraft) return;
    const targetMeal = fieldMeal ?? defaultMeal;
    if (voiceSession.stopping) {
      const activeSession = composerSessionRef.current;
      void voiceSession.waitUntilStopped().then(() => {
        if (composerSessionRef.current !== activeSession) return;
        runDraftCapture(
          {
            text: revisionTextRef.current,
            revision: true,
            meal: targetMeal,
            date,
          },
          { inStage: true },
        );
      });
      return;
    }
    runDraftCapture(
      {
        text: revisionText,
        revision: true,
        meal: targetMeal,
        date,
      },
      { inStage: true },
    );
  };

  const capture = (captureInput?: Parameters<typeof activeDraft.capture>[0]) => {
    if (captureInput) {
      runDraftCapture(captureInput, { inStage: false });
      return;
    }
    const isRevision = conversation && !photo && activeDraft.draft?.meal === fieldMeal && activeDraft.draft?.date === date;
    if (isRevision) {
      reviseDraft();
    } else {
      startDraft();
    }
  };

  const openCamera = (meal: string) => {
    voiceSession.cancel();
    router.push({ pathname: '/barcode', params: { meal, date, mode: 'photo', returnTo: returnTab } });
  };

  const openBarcode = (meal: string) => {
    voiceSession.cancel();
    router.push({ pathname: '/barcode', params: { meal, date, mode: 'barcode', returnTo: returnTab } });
  };

  const applyPendingInputRef = useRef<() => void>(() => {});
  useEffect(() => {
    applyPendingInputRef.current = () => {
      const pending = consumePendingMealInput(returnTab);
      if (pending) {
        const currentDate = dateRef.current;
        const targetDate = pending.date ?? currentDate;
        if (pending.date && pending.date !== currentDate) {
          onTargetDateChangeRef.current?.(pending.date);
        }
        const targetMeal = pending.meal ?? defaultMeal;
        if ('text' in pending) {
          if (activeDraft.capturing || capturingLockRef.current) {
            cancelDraftCapture();
          }
          const session = bumpComposerSession();
          fieldMealRef.current = targetMeal;
          setFieldMeal(targetMeal);
          descriptionRef.current = pending.text;
          setDescription(pending.text);
          setExpandedFoodKey(null);
          setPhoto(null);
          setConversation(false);
          onNoticeRef.current?.('');
          onExternalOpen?.();
          if (pending.autoSubmit && pending.text.trim()) {
            pendingAutoDraftRef.current = { text: pending.text, meal: targetMeal, date: targetDate, session };
          }
          return;
        }
        const isFreshShare = pending.source === 'share';
        if (isFreshShare || fieldMealRef.current !== targetMeal) {
          if (activeDraft.capturing || capturingLockRef.current) {
            cancelDraftCapture();
          }
          bumpComposerSession();
          voiceTargetRef.current = null;
          cancelVoice();
          fieldMealRef.current = targetMeal;
          setFieldMeal(targetMeal);
          descriptionRef.current = '';
          setDescription('');
          setConversation(false);
          resetSearch();
          activeDraft.clearError();
        }
        setExpandedFoodKey(null);
        setPhoto(pending.photo);
        setShareError(null);
        onNoticeRef.current?.('');
        onExternalOpen?.();
        return;
      }
      if (returnTab === 'today') {
        const pendingNotice = consumePendingMealNotice();
        if (pendingNotice) {
          if (fieldMealRef.current) {
            setShareError(pendingNotice);
          } else {
            onNoticeRef.current?.(pendingNotice);
          }
        }
      }
    };
  });

  useFocusEffect(useCallback(() => {
    applyPendingInputRef.current();
    const unsubscribe = subscribePendingMealInput(() => {
      applyPendingInputRef.current();
    });
    return () => {
      unsubscribe();
      pendingAutoDraftRef.current = null;
      voiceTargetRef.current = null;
      cancelVoice();
    };
  }, [cancelVoice]));

  const voice = (meal: string) => {
    pendingAutoDraftRef.current = null;
    if (voiceSession.active && fieldMeal === meal) {
      voiceSession.stop();
      return;
    }
    const isRevisionTarget = fieldMeal === meal
      && conversation
      && activeDraft.draft?.meal === meal
      && activeDraft.draft?.date === date;
    const targetField: 'description' | 'revision' = isRevisionTarget ? 'revision' : 'description';
    const sameMeal = fieldMeal === meal;
    if (!sameMeal) {
      bumpComposerSession();
      fieldMealRef.current = meal;
      setFieldMeal(meal);
      descriptionRef.current = '';
      setDescription('');
      setExpandedFoodKey(null);
      setPhoto(null);
      activeDraft.clearError();
    }
    setExpandedFoodKey(null);
    setVoiceError(null);
    onNotice?.('');
    inputRef.current?.blur();
    Keyboard.dismiss();
    lastVoiceTextRef.current = null;
    voiceTargetRef.current = { session: composerSessionRef.current, field: targetField };
    void voiceSession.start(
      sameMeal
        ? () => (isRevisionTarget ? revisionTextRef.current : descriptionRef.current)
        : '',
    );
  };

  const resumeDraft = () => {
    voiceTargetRef.current = null;
    voiceSession.cancel();
    closeExpandedFood();
    hapticSelection();
    setConversation(true);
  };

  const saveOfflinePhoto = (meal: string) => {
    if (!photo) return;
    const activeSession = composerSessionRef.current;
    void action.run(async () => {
      await controller.saveOfflinePhotoDraft({ meal, note: description, imageDataUrl: photo.imageDataUrl, date });
      hapticSuccess();
      if (composerSessionRef.current === activeSession) {
        closeField();
      }
      onNotice?.('Photo draft saved on this device.');
    });
  };

  return {
    date,
    unit,
    mealSections,
    fieldMeal,
    conversation,
    setConversation,
    editDraft: (meal: string) => { openField(meal); setConversation(true); },
    composerSession,
    description,
    revisionText,
    expandedFoodKey: activeExpandedFoodKey,
    photo,
    setPhoto,
    shareError,
    liveQuery,
    calorieQuery,
    isCalorieSearch,
    disableTypoCorrection,
    setExactQueryOverride,
    search,
    staleQuery,
    searchPending,
    yoursMatches,
    databaseMatches,
    blocked,
    ai,
    action,
    activeDraft,
    voiceSession,
    voiceError,
    inputRef,
    openField,
    setMeal,
    closeField,
    toggleExpandedFood,
    closeExpandedFood,
    submitFoodAdd,
    changeDescription,
    changeRevisionText,
    startDraft,
    reviseDraft,
    resumeDraft,
    exitConversation,
    cancelDraftCapture,
    capture,
    openCamera,
    openBarcode,
    voice,
    saveOfflinePhoto,
  };
}

export type MealInlineComposerController = ReturnType<typeof useMealInlineComposer>;

const RESULTS_PER_PAGE = 4;
const RESULT_ROW_HEIGHT = 64;
const FILL_RESULT_ROW_HEIGHT = 64;
const PAGER_BODY_HEIGHT = RESULTS_PER_PAGE * RESULT_ROW_HEIGHT;
const PAGER_FOOTER_HEIGHT = 36;
const SPARKLE_SLOT_HEIGHT = 44;
const MAX_VISIBLE_DOTS = 7;

/** Scrolls a mounted node to the top of its parent ScrollView when activated or when the keyboard opens. */
export function useScrollNodeIntoView(
  scrollRef: RefObject<ComponentRef<typeof ScrollView> | null> | undefined,
  scrollOffsetRef: RefObject<number> | undefined,
  getNode: () => ComponentRef<typeof View> | null | undefined,
  activeKey: string | null,
) {
  useEffect(() => {
    if (!activeKey || !scrollRef) return;
    const scrollToNode = () => {
      const scrollNode = scrollRef.current;
      const targetNode = getNode();
      if (!scrollNode || !targetNode) return;
      scrollNode.measureInWindow((_sx, scrollY) => {
        targetNode.measureInWindow((_rx, nodeY) => {
          const targetY = (scrollOffsetRef?.current ?? 0) + (nodeY - scrollY) - 8;
          scrollNode.scrollTo({ y: Math.max(0, targetY), animated: true });
        });
      });
    };
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleScroll = (delayMs: number) => {
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        scrollToNode();
      }, delayMs);
    };
    scheduleScroll(32);
    const sub = Keyboard.addListener('keyboardDidShow', () => scheduleScroll(16));
    return () => {
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      sub.remove();
    };
  }, [activeKey, getNode, scrollOffsetRef, scrollRef]);
}

/**
 * Returns a callback that keeps any focused form/input node cleanly above the
 * active soft keyboard (and re-adjusts automatically whenever the keyboard
 * opens or resizes).
 */
export function useScrollAboveKeyboard(
  scrollRef: RefObject<ComponentRef<typeof ScrollView> | null>,
  scrollOffsetRef: RefObject<number>,
) {
  const activeNodeRef = useRef<ComponentRef<typeof View> | null>(null);
  const keyboardHeightRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measureAndScroll = useCallback((explicitKeyboardHeight?: number) => {
    const scrollNode = scrollRef.current;
    const targetNode = activeNodeRef.current;
    if (!scrollNode || !targetNode) return;
    const kbHeight = explicitKeyboardHeight ?? keyboardHeightRef.current;
    const windowHeight = Dimensions.get('window').height;
    scrollNode.measureInWindow((_sx, scrollY, _sw, scrollH) => {
      targetNode.measureInWindow((_nx, nodeY, _nw, nodeH) => {
        const nextY = computeScrollTargetAboveKeyboard({
          currentScrollY: scrollOffsetRef.current ?? 0,
          scrollViewTop: scrollY,
          scrollViewHeight: scrollH,
          nodeTop: nodeY,
          nodeHeight: nodeH,
          windowHeight,
          keyboardHeight: kbHeight,
        });
        if (nextY !== null) {
          scrollNode.scrollTo({ y: nextY, animated: true });
        }
      });
    });
  }, [scrollOffsetRef, scrollRef]);

  const scheduleMeasure = useCallback((delayMs: number, explicitKeyboardHeight?: number) => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      measureAndScroll(explicitKeyboardHeight);
    }, delayMs);
  }, [measureAndScroll]);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, event => {
      const h = event.endCoordinates?.height ?? 0;
      keyboardHeightRef.current = h;
      // Wait for React to commit the increased ScrollView paddingBottom before measuring & scrolling.
      scheduleMeasure(32, h);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      keyboardHeightRef.current = 0;
      activeNodeRef.current = null;
    });
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      showSub.remove();
      hideSub.remove();
    };
  }, [scheduleMeasure]);

  return useCallback((node: ComponentRef<typeof View> | null) => {
    activeNodeRef.current = node;
    if (node) {
      scheduleMeasure(32);
    }
  }, [scheduleMeasure]);
}

/** Shared scroll-to-active-meal effect used by Today and History when opening the inline composer. */
export function useScrollToMealComposer(
  scrollRef: RefObject<ComponentRef<typeof ScrollView> | null>,
  scrollOffsetRef: RefObject<number>,
  mealRowRefs: RefObject<Record<string, ComponentRef<typeof View> | null>>,
  composer: MealInlineComposerController,
) {
  const activeMeal = composer.fieldMeal;
  const getNode = useCallback(
    () => (activeMeal ? mealRowRefs.current?.[activeMeal] : null),
    [activeMeal, mealRowRefs],
  );
  useScrollNodeIntoView(scrollRef, scrollOffsetRef, getNode, activeMeal);
}

/** Quiet Doop-style geometric line mark for the reserved results pane before typing. */
function ComposerEmptyArtwork() {
  return (
    <View style={styles.emptyArtwork} pointerEvents="none" accessible={false}>
      <Svg width={132} height={116} viewBox="0 0 132 116">
        <Circle cx={66} cy={58} r={46} fill="none" stroke={colors.border} strokeWidth={1} strokeDasharray="3 5" strokeOpacity={0.34} />
        <Circle cx={66} cy={58} r={28} fill="none" stroke={colors.border} strokeWidth={1} strokeOpacity={0.28} />
        <Circle cx={66} cy={58} r={17} fill="none" stroke={colors.accent} strokeWidth={1} strokeOpacity={0.22} />
        <Line x1={32} y1={43} x2={32} y2={73} stroke={colors.muted} strokeWidth={1.1} strokeLinecap="round" strokeOpacity={0.24} />
        <Path d="M29 43v8a3 3 0 0 0 6 0v-8" fill="none" stroke={colors.muted} strokeWidth={1.1} strokeLinecap="round" strokeOpacity={0.24} />
        <Path d="M100 43v30M100 43c2.8 0 4.2 3.2 4.2 9.5 0 3.2-1.4 5.5-4.2 5.5" fill="none" stroke={colors.muted} strokeWidth={1.1} strokeLinecap="round" strokeOpacity={0.24} />
        <Path d="M97 22l1.4 3.6 3.6 1.4-3.6 1.4-1.4 3.6-1.4-3.6-3.6-1.4 3.6-1.4Z" fill={colors.accent} fillOpacity={0.32} />
        <Circle cx={33} cy={88} r={1.8} fill={colors.accent} fillOpacity={0.28} />
      </Svg>
    </View>
  );
}

export interface SearchPagerState {
  query: string;
  anchorIndex: number;
}

export interface LocalFoodSearchPagerProps {
  query: string;
  candidates: SearchCandidate[];
  pending: boolean;
  error?: string | null | undefined;
  energyUnit: 'kcal' | 'kJ';
  requestedQuantity?: Quantity | null | undefined;
  globalUnits?: readonly FoodUnit[] | undefined;
  disabled?: boolean | undefined;
  emptyMessage?: string | undefined;
  emptyAction?: React.ReactNode;
  addLabel: (food: FoodRecord) => string;
  onAdd: (food: FoodRecord, quantity: Quantity) => void;
  onSelectCandidate?: ((candidate: SearchCandidate, quantity: Quantity) => void) | undefined;
  onLongPress?: ((food: FoodRecord) => void) | undefined;
  longPressLabel?: ((food: FoodRecord) => string) | undefined;
  loggedMealsForFood?: ((food: FoodRecord) => string[]) | undefined;
  trailingIcon?: 'chevron' | 'plus' | undefined;
  footerHint?: string | undefined;
  fill?: boolean | undefined;
  onBackdropPress?: (() => void) | undefined;
  pageState?: SearchPagerState | undefined;
  onPageStateChange?: ((next: SearchPagerState) => void) | undefined;
}

/** Fixed-height or full-height swipe-paginated local food results tray shared by Today, History, and Recipe ingredient search. */
export function LocalFoodSearchPager({
  query,
  candidates,
  pending,
  error,
  energyUnit,
  requestedQuantity = null,
  globalUnits,
  disabled = false,
  emptyMessage = 'No local matches.',
  emptyAction,
  addLabel,
  onAdd,
  onSelectCandidate,
  onLongPress,
  longPressLabel,
  loggedMealsForFood,
  trailingIcon = 'chevron',
  footerHint,
  fill = false,
  onBackdropPress,
  pageState: controlledPageState,
  onPageStateChange,
}: LocalFoodSearchPagerProps) {
  const pagerRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const [pageWidth, setPageWidth] = useState(0);
  const [trayHeight, setTrayHeight] = useState(0);
  const perPage = fill
    ? (trayHeight > 0
      ? computeResultsPerPage(trayHeight, FILL_RESULT_ROW_HEIGHT, PAGER_FOOTER_HEIGHT, 1, 12)
      : RESULTS_PER_PAGE)
    : RESULTS_PER_PAGE;
  const [localPageState, setLocalPageState] = useState<SearchPagerState>({ query, anchorIndex: 0 });
  const pageState = controlledPageState ?? localPageState;
  const setPageState = useCallback((next: SearchPagerState) => {
    if (controlledPageState === undefined) setLocalPageState(next);
    onPageStateChange?.(next);
  }, [controlledPageState, onPageStateChange]);
  const pages = useMemo(() => paginateList(candidates, perPage), [candidates, perPage]);
  const pageCount = pages.length;
  const currentPage =
    pageState.query === query && perPage > 0
      ? Math.min(Math.floor(Math.max(0, pageState.anchorIndex) / perPage), Math.max(0, pageCount - 1))
      : 0;

  const pagerMounted = Boolean(!error && query && !(pending && pageCount === 0) && pageCount > 0);
  const lastSyncedLayoutRef = useRef<{ query: string; perPage: number; pageWidth: number } | null>(null);
  useEffect(() => {
    if (!pagerMounted) {
      lastSyncedLayoutRef.current = null;
      return;
    }
    if (pageWidth <= 0) return;
    const prev = lastSyncedLayoutRef.current;
    if (prev && prev.query === query && prev.perPage === perPage && prev.pageWidth === pageWidth) return;
    lastSyncedLayoutRef.current = { query, perPage, pageWidth };
    pagerRef.current?.scrollTo({ x: currentPage * pageWidth, animated: false });
  }, [currentPage, pageWidth, pagerMounted, perPage, query]);

  const goToPage = (nextPage: number) => {
    const clamped = Math.max(0, Math.min(pageCount - 1, nextPage));
    setPageState({ query, anchorIndex: clamped * perPage });
    if (pageWidth > 0) {
      pagerRef.current?.scrollTo({ x: clamped * pageWidth, animated: true });
    }
  };

  const dotWindowStart = pageCount <= MAX_VISIBLE_DOTS
    ? 0
    : Math.max(0, Math.min(currentPage - Math.floor(MAX_VISIBLE_DOTS / 2), pageCount - MAX_VISIBLE_DOTS));
  const dotIndices = Array.from(
    { length: Math.min(pageCount, MAX_VISIBLE_DOTS) },
    (_, offset) => dotWindowStart + offset,
  );
  const visiblePages = pageWidth > 0 ? pages : pages.slice(0, 1);

  return (
    <View
      style={fill ? styles.resultsBoxFill : styles.resultsBox}
      onLayout={event => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        const nextHeight = Math.round(event.nativeEvent.layout.height);
        if (nextWidth > 0 && nextWidth !== pageWidth) setPageWidth(nextWidth);
        if (fill && nextHeight > 0 && nextHeight !== trayHeight) setTrayHeight(nextHeight);
      }}
    >
      <View style={fill ? styles.resultsBodyFill : styles.resultsBody}>
        {error ? (
          <View style={styles.resultsState}>
            <ErrorMessage message={error} />
          </View>
        ) : !query ? (
          onBackdropPress ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss search"
              onPress={onBackdropPress}
              style={styles.emptyArtworkHit}
            >
              <ComposerEmptyArtwork />
            </Pressable>
          ) : (
            <ComposerEmptyArtwork />
          )
        ) : pending && pageCount === 0 ? (
          <View style={styles.resultsState}>
            <Muted>Searching foods…</Muted>
          </View>
        ) : pageCount === 0 ? (
          onBackdropPress ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss search"
              onPress={onBackdropPress}
              style={styles.resultsState}
            >
              <Muted>{emptyMessage}</Muted>
              {emptyAction}
            </Pressable>
          ) : (
            <View style={styles.resultsState}>
              <Muted>{emptyMessage}</Muted>
              {emptyAction}
            </View>
          )
        ) : (
          <ScrollView
            ref={pagerRef}
            horizontal
            pagingEnabled
            nestedScrollEnabled
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={16}
            pointerEvents={pending ? 'none' : 'auto'}
            onScroll={event => {
              if (pageWidth <= 0) return;
              const next = Math.max(0, Math.min(pageCount - 1, Math.round(event.nativeEvent.contentOffset.x / pageWidth)));
              if (next !== currentPage) setPageState({ query, anchorIndex: next * perPage });
            }}
            style={[fill ? styles.pagerScrollFill : styles.pagerScroll, pending && styles.pagerDimmed]}
          >
            {visiblePages.map((pageItems, pageIndex) => {
              const rows = (
                <>
                  {pageItems.map(candidate => {
                    const effectiveFood = globalUnits && globalUnits.length > 0
                      ? withUnits(candidate.food, globalUnits)
                      : candidate.food;
                    const resolvedRequested = resolveRequestedPortionForFood(
                      effectiveFood,
                      requestedQuantity,
                      availableUnits(effectiveFood),
                    );
                    const portion = resolvedRequested ?? defaultQuantity(effectiveFood);
                    const nutrients = calculateNutrition(effectiveFood, portion);
                    const portionText = formatQuantityLabel(portion);
                    const source = foodSource(candidate.food, candidate.sourceLabel);
                    const loggedMeals = loggedMealsForFood ? loggedMealsForFood(candidate.food) : [];
                    const selectedFood = resolvedRequested ? effectiveFood : candidate.food;
                    return (
                      <Pressable
                        key={`${candidate.food.source_pack_id ?? 'yours'}:${candidate.food.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={foodRowLabel(addLabel(candidate.food), source, portionText, energy(nutrients.kcal, energyUnit), loggedMeals)}
                        accessibilityHint={onLongPress ? 'Tap to choose portion and meal, hold for full nutrition' : undefined}
                        accessibilityActions={onLongPress ? [{ name: 'longpress', label: longPressLabel?.(candidate.food) ?? `Open full nutrition for ${candidate.food.name}` }] : undefined}
                        onAccessibilityAction={onLongPress ? event => {
                          if (event.nativeEvent.actionName === 'longpress') onLongPress(candidate.food);
                        } : undefined}
                        disabled={disabled || pending}
                        delayLongPress={380}
                        onLongPress={onLongPress ? () => { hapticMedium(); onLongPress(candidate.food); } : undefined}
                        onPress={() => (onSelectCandidate ? onSelectCandidate({ ...candidate, food: selectedFood }, portion) : onAdd(selectedFood, portion))}
                        style={({ pressed }) => [styles.result, fill && styles.resultFill, pressed && styles.resultPressed]}
                      >
                        <View style={styles.resultGlyph}>
                          <DoopIcon name={inferFoodGlyph(candidate.food.name, kindOf(candidate.food))} size={16} color={colors.muted} />
                        </View>
                        <View style={styles.resultCopy}>
                          <Text numberOfLines={1} style={styles.resultName}>{candidate.food.name}</Text>
                          <Text numberOfLines={2} style={styles.resultMeta}>
                            {source ? `${source} · ` : ''}{portionText}
                            {loggedMeals.length ? <> · <Text style={styles.resultLogged}>In {loggedMeals.join(', ')}</Text></> : null}
                          </Text>
                        </View>
                        <Text style={styles.resultEnergy}>{number(energyValue(nutrients.kcal, energyUnit))}</Text>
                        <View style={styles.resultTrailing}>
                          <DoopIcon name={trailingIcon === 'plus' ? 'plus' : 'chevronRight'} size={14} color={colors.muted} />
                        </View>
                      </Pressable>
                    );
                  })}
                  {fill && onBackdropPress ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Dismiss search"
                      onPress={onBackdropPress}
                      style={styles.pagerEmptyFill}
                    />
                  ) : null}
                </>
              );
              if (fill) {
                return (
                  <ScrollView
                    key={pageIndex}
                    nestedScrollEnabled
                    keyboardShouldPersistTaps="handled"
                    showsVerticalScrollIndicator={false}
                    style={[styles.pagerPageFill, pageWidth > 0 ? { width: pageWidth } : styles.pagerPageFull]}
                    contentContainerStyle={styles.pagerPageFillContent}
                  >
                    {rows}
                  </ScrollView>
                );
              }
              return (
                <View key={pageIndex} style={[styles.pagerPage, pageWidth > 0 ? { width: pageWidth } : styles.pagerPageFull]}>
                  {rows}
                </View>
              );
            })}
          </ScrollView>
        )}
      </View>
      <View style={styles.pagerFooter}>
        {query && !pending && pageCount > 0 ? (
          <>
            <Text style={styles.pagerMeta}>{`${candidates.length} ${candidates.length === 1 ? 'match' : 'matches'}`}</Text>
            {pageCount > 1 ? (
              <>
                <View style={styles.pagerDots}>
                  {dotIndices.map(index => (
                    <View key={index} style={[styles.pagerDot, index === currentPage && styles.pagerDotActive]} />
                  ))}
                </View>
                <View style={styles.pagerNav}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Previous results page"
                    accessibilityState={{ disabled: currentPage === 0 }}
                    disabled={currentPage === 0}
                    onPress={() => goToPage(currentPage - 1)}
                    style={[styles.pagerNavBtn, currentPage === 0 && styles.pagerNavDisabled]}
                  >
                    <DoopIcon name="chevronLeft" size={14} color={colors.muted} />
                  </Pressable>
                  <Text style={styles.pagerCount}>{`${currentPage + 1}/${pageCount}`}</Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Next results page"
                    accessibilityState={{ disabled: currentPage >= pageCount - 1 }}
                    disabled={currentPage >= pageCount - 1}
                    onPress={() => goToPage(currentPage + 1)}
                    style={[styles.pagerNavBtn, currentPage >= pageCount - 1 && styles.pagerNavDisabled]}
                  >
                    <DoopIcon name="chevronRight" size={14} color={colors.muted} />
                  </Pressable>
                </View>
              </>
            ) : footerHint ? (
              <Text numberOfLines={1} style={styles.pagerHint}>{footerHint}</Text>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

export function MealComposerField({
  composer,
  meal,
  entries = [],
  onEnsureVisible,
  fill = false,
  active = true,
  modeProgress,
}: {
  composer: MealInlineComposerController;
  meal: string;
  entries?: DiaryEntrySnapshot[] | undefined;
  onEnsureVisible?: ((node: ComponentRef<typeof View> | null) => void) | undefined;
  fill?: boolean | undefined;
  active?: boolean | undefined;
  modeProgress?: SharedValue<number> | undefined;
}) {
  const {
    date,
    unit,
    mealSections,
    composerSession,
    description,
    expandedFoodKey,
    photo,
    setPhoto,
    shareError,
    liveQuery,
    calorieQuery,
    isCalorieSearch,
    disableTypoCorrection,
    setExactQueryOverride,
    search,
    staleQuery,
    searchPending,
    yoursMatches,
    databaseMatches,
    blocked,
    ai,
    action,
    activeDraft,
    voiceSession,
    voiceError,
    inputRef,
    closeField,
    toggleExpandedFood,
    closeExpandedFood,
    submitFoodAdd,
    changeDescription,
    openCamera,
    openBarcode,
    voice,
    saveOfflinePhoto,
  } = composer;
  const { controller } = useAppRuntime();
  const reducedMotion = useReducedMotion();
  const localInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const { sharedContext, error: sharedError } = useLibrarySharedContext(date, {
    entries,
    enabled: Boolean(liveQuery),
    energyUnit: unit,
    meals: mealSections,
    includePins: false,
  });
  const resultsScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const resultsScrollOffsetRef = useRef(0);
  const submitForSession = useCallback((input: FoodAddSubmission) =>
    submitFoodAdd(input, composerSession), [composerSession, submitFoodAdd]);
  const ensureResultsVisible = useScrollAboveKeyboard(resultsScrollRef, resultsScrollOffsetRef);

  useEffect(() => {
    resultsScrollRef.current?.scrollTo({ y: 0, animated: false });
    resultsScrollOffsetRef.current = 0;
  }, [liveQuery]);

  useEffect(() => {
    if (!active || !composer.fieldMeal || voiceSession.active || photo || expandedFoodKey || blocked) return;
    localInputRef.current?.focus();
  }, [active, blocked, composer.fieldMeal, expandedFoodKey, photo, voiceSession.active]);

  const searchBarTransitionStyle = useAnimatedStyle(() => {
    if (!modeProgress) return {};
    const p = modeProgress.value;
    return {
      opacity: interpolate(p, [0, 0.48], [1, 0], Extrapolation.CLAMP),
      transform: [
        { translateY: reducedMotion ? 0 : interpolate(p, [0, 1], [0, -18], Extrapolation.CLAMP) },
        { scale: reducedMotion ? 1 : interpolate(p, [0, 1], [1, 0.985], Extrapolation.CLAMP) },
      ],
    };
  });

  const resultsTransitionStyle = useAnimatedStyle(() => {
    if (!modeProgress) return {};
    const p = modeProgress.value;
    return {
      opacity: interpolate(p, [0, 0.48], [1, 0], Extrapolation.CLAMP),
      transform: [
        { translateY: reducedMotion ? 0 : interpolate(p, [0, 1], [0, -34], Extrapolation.CLAMP) },
      ],
    };
  });

  const dismissExpanded = useCallback(() => {
    closeExpandedFood();
    Keyboard.dismiss();
  }, [closeExpandedFood]);

  const hasMatches = yoursMatches.length > 0 || databaseMatches.length > 0;
  const prompt = packPrompt(controller.deps.catalog.listMountedPacks());
  const emptyMessage = calorieQuery
    ? (calorieQuery.isRange
      ? 'No meals found in that calorie range.'
      : `No meals found around ${number(energyValue(calorieQuery.targetKcal, calorieQuery.unit))} ${calorieQuery.unit}.`)
    : prompt?.message ?? 'No local matches.';

  const resume = !photo && activeDraft.draft?.meal === meal && activeDraft.draft?.date === date;
  const [measuredLineHeight, setMeasuredLineHeight] = useState(COMPACT_PROMPT_HEIGHT);
  const [emptyInputHeight, setEmptyInputHeight] = useState(COMPACT_PROMPT_HEIGHT);
  const [mirrorTextHeight, setMirrorTextHeight] = useState(COMPACT_PROMPT_HEIGHT);
  const lineBaseline = Math.max(COMPACT_PROMPT_HEIGHT, measuredLineHeight);
  const singleLineHeight = Math.max(lineBaseline, Math.min(emptyInputHeight, lineBaseline + 10));
  const [inputContentHeight, setInputContentHeight] = useState(COMPACT_PROMPT_HEIGHT);
  // Mirror-measured wrapped height does not depend on the animated box height, preventing
  // iOS Fabric TextInput from stalling at one line when text wraps without a layout resize.
  const effectiveContentHeight = !description
    ? singleLineHeight
    : Platform.OS === 'ios'
      ? mirrorTextHeight
      : Math.max(mirrorTextHeight, inputContentHeight);
  const expandedField = shouldExpandPromptField(description, effectiveContentHeight, singleLineHeight);
  const targetFieldHeight = computePromptFieldHeight(expandedField, effectiveContentHeight, singleLineHeight);
  const maxExpandedHeight = computePromptFieldHeight(true, EXPANDED_PROMPT_MAX_HEIGHT * 4, singleLineHeight);
  const animatedFieldHeight = useSharedValue(targetFieldHeight);
  useEffect(() => {
    if (reducedMotion) {
      animatedFieldHeight.set(targetFieldHeight);
    } else {
      animatedFieldHeight.set(withTiming(targetFieldHeight, { duration: 75, easing: Easing.out(Easing.cubic) }));
    }
  }, [animatedFieldHeight, reducedMotion, targetFieldHeight]);
  const inputBoxStyle = useAnimatedStyle(() => ({ height: animatedFieldHeight.value }));

  const captureErrorHere = activeDraft.actionError?.meal === meal && activeDraft.actionError.date === date
    ? activeDraft.actionError
    : null;
  const hasDraftInput = Boolean(description.trim() || photo);
  const canDraftNow = !blocked && !ai.loading && Boolean(ai.value) && hasDraftInput && captureErrorHere?.code !== 'plan_ineligible';

  const highlightDraft = canDraftNow && (!!photo || suggestDraft(liveQuery, [...yoursMatches, ...databaseMatches],
    searchPending || !!search.error || !!search.failedPackIds.length));
  const draftRowStyle = useAnimatedStyle(() => {
    const backgroundColor = highlightDraft ? colors.surface : colors.dock;
    return { backgroundColor: reducedMotion ? backgroundColor : withTiming(backgroundColor, { duration: 75 }) };
  });

  const resultsContent = (
    <>
      <View style={styles.sparkleSlot}>
        {calorieQuery && !photo ? (
          <View style={styles.sparkleHint}>
            <DoopIcon name="search" size={15} color={colors.accent} />
            <Text numberOfLines={1} style={styles.sparkleHintText}>
              {calorieQuery.isRange
                ? `Meals between ${number(energyValue(calorieQuery.minKcal, calorieQuery.unit))}–${number(energyValue(calorieQuery.maxKcal, calorieQuery.unit))} ${calorieQuery.unit}`
                : `Meals around ${number(energyValue(calorieQuery.targetKcal, calorieQuery.unit))} ${calorieQuery.unit}`}
            </Text>
          </View>
        ) : (
          <Animated.View style={[styles.draftRow, draftRowStyle]}>
            <SpringPressable
              accessibilityRole="button"
              accessibilityLabel="Draft with AI"
              accessibilityState={{ disabled: !canDraftNow }}
              disabled={!canDraftNow}
              onPress={() => {
                hapticMedium();
                composer.startDraft();
              }}
              scaleTo={0.985}
              style={[styles.draftAction, !canDraftNow && styles.draftDisabled]}
            >
              <DoopIcon name="sparkle" size={20} color={canDraftNow ? colors.accent : colors.muted} />
              <Text style={[styles.draftLabel, highlightDraft && styles.draftHighlight]}>Draft with AI</Text>
              {!resume && <DoopIcon name="chevronRight" size={18} color={highlightDraft ? colors.accent : colors.muted} />}
            </SpringPressable>
            {resume && (
              <>
                <View style={styles.draftDivider} />
                <SpringPressable
                  accessibilityRole="button"
                  accessibilityLabel="Resume draft"
                  accessibilityState={{ disabled: blocked }}
                  disabled={blocked}
                  onPress={composer.resumeDraft}
                  style={[styles.resumeAction, blocked && styles.draftDisabled]}
                >
                  <Text style={styles.resumeLabel}>Resume draft</Text>
                  <DoopIcon name="chevronRight" size={16} color={colors.muted} />
                </SpringPressable>
              </>
            )}
          </Animated.View>
        )}
      </View>

      <RevealPanel visible={!!photo} direction="down" style={styles.fieldOptions}>
        <Button label="Save offline" quiet disabled={blocked} onPress={() => saveOfflinePhoto(meal)} />
      </RevealPanel>

      <ErrorMessage message={shareError ?? (fill ? (action.error ?? activeDraft.error) : null) ?? voiceError ?? search.error ?? ai.error ?? sharedError} />

      {!liveQuery ? (
        fill ? (
          <Pressable
            disabled={blocked}
            accessibilityRole="button"
            accessibilityLabel="Dismiss search"
            onPress={closeField}
            style={styles.emptyArtworkHit}
          >
            <ComposerEmptyArtwork />
          </Pressable>
        ) : (
          <ComposerEmptyArtwork />
        )
      ) : (
        <>
          {!staleQuery && search.correctedQuery && !disableTypoCorrection ? (
            <View style={styles.correctionRow}>
              <Text style={styles.correctionText} numberOfLines={1}>
                Showing results for <Text style={styles.correctionTerm}>{search.correctedQuery}</Text>
              </Text>
              <Pressable
                disabled={blocked}
                accessibilityRole="button"
                accessibilityLabel={`Search literally for ${liveQuery}`}
                onPress={() => setExactQueryOverride(liveQuery)}
                style={styles.correctionAction}
              >
                <Text style={styles.correctionActionText}>Search exact</Text>
              </Pressable>
            </View>
          ) : null}
          <View
            pointerEvents={staleQuery ? 'none' : 'auto'}
            style={staleQuery && hasMatches ? styles.resultsDimmed : undefined}
          >
            <FoodSearchSections
              query={search.scopeKey}
              yours={yoursMatches}
              database={databaseMatches}
              hasMoreYours={search.hasMoreYours}
              hasMoreDatabase={search.hasMoreDatabase}
              disclosure={search.disclosure}
              disclosureConfig={search.config}
              onShowMore={search.showMore}
              loadingBucket={search.loadingBucket}
              failedRequest={search.failedRequest}
              failedPackIds={search.failedPackIds}
              meal={meal}
              date={date}
              shared={sharedContext}
              allowSwipeToPin={false}
              expandedKey={expandedFoodKey}
              preferDefaultPortion={isCalorieSearch}
              requestedQuantity={search.requestedQuantity}
              resetPortionOnCollapse
              onToggleKey={toggleExpandedFood}
              onCloseKey={closeExpandedFood}
              onSubmitAdd={submitForSession}
              onBeforeOpenDetail={voiceSession.cancel}
              onDismissInline={expandedFoodKey && !blocked && !staleQuery ? dismissExpanded : undefined}
              onEnsureVisible={fill ? ensureResultsVisible : onEnsureVisible}
              disabled={blocked || staleQuery}
            />
          </View>
          {searchPending && !hasMatches && <Muted style={styles.resultsStatus}>Searching local foods…</Muted>}
          {!searchPending && !hasMatches && (
            <View style={styles.resultsEmptyState}>
              <Muted>{emptyMessage}</Muted>
              {prompt ? (
                <Button
                  label={prompt.action}
                  quiet
                  onPress={() => {
                    closeField();
                    router.push({ pathname: '/settings', params: { section: 'databases' } });
                  }}
                />
              ) : null}
            </View>
          )}
          {expandedFoodKey ? (
            <Pressable
              disabled={blocked}
              accessibilityRole="button"
              accessibilityLabel="Dismiss active food editor"
              onPress={dismissExpanded}
              style={styles.stageTapOffFill}
            />
          ) : fill ? (
            <Pressable
              disabled={blocked}
              accessibilityRole="button"
              accessibilityLabel="Dismiss search"
              onPress={closeField}
              style={styles.stageTapOffFill}
            />
          ) : null}
        </>
      )}
    </>
  );

  const inner = (
    <>
      <Animated.View style={[styles.fieldRow, fill && styles.fieldRowFill, searchBarTransitionStyle]}>
        <Pressable accessibilityRole="button" accessibilityLabel={`Close ${meal} input`} disabled={blocked} onPress={closeField} style={[styles.circle, styles.closeCircle, styles.fieldTopAction]}><DoopIcon name="close" size={15} color={colors.muted} /></Pressable>
        {photo && (
          <Pressable accessibilityRole="button" accessibilityLabel="Remove attached photo" disabled={blocked} onPress={() => setPhoto(null)} style={[styles.inlineThumbWrap, styles.fieldTopThumb]}>
            <Image source={{ uri: photo.uri }} accessibilityLabel="Attached meal photo" style={styles.inlineThumb} />
          </Pressable>
        )}
        <Animated.View style={[styles.mealInputBox, expandedField && styles.mealInputBoxExpanded, inputBoxStyle]}>
          <Text
            accessible={false}
            aria-hidden
            importantForAccessibility="no"
            pointerEvents="none"
            numberOfLines={1}
            onLayout={e => {
              const nextLineHeight = Math.ceil(e.nativeEvent.layout.height);
              if (nextLineHeight > 0 && nextLineHeight !== measuredLineHeight) {
                setMeasuredLineHeight(nextLineHeight);
              }
            }}
            style={[styles.mealInput, styles.measureSingleLine]}
          >
            Ag
          </Text>
          <Text
            accessible={false}
            aria-hidden
            importantForAccessibility="no"
            pointerEvents="none"
            onLayout={e => {
              const nextWrappedHeight = Math.ceil(e.nativeEvent.layout.height);
              if (nextWrappedHeight > 0 && nextWrappedHeight !== mirrorTextHeight) {
                setMirrorTextHeight(nextWrappedHeight);
              }
            }}
            style={[styles.mealInput, styles.measureWrappedText]}
          >
            {description ? (description.endsWith('\n') ? `${description} ` : description) : ' '}
          </Text>
          <Pressable style={styles.mealInputHit} onPress={() => localInputRef.current?.focus()}>
            <TextInput
              ref={node => {
                localInputRef.current = node;
                if (active) inputRef.current = node;
              }}
              multiline
              {...(Platform.OS === 'web' ? { numberOfLines: 1 } : {})}
              submitBehavior="newline"
              textAlignVertical="top"
              accessibilityLabel={`Add food to ${meal}`}
              placeholder={fill ? 'Search food…' : meal}
              placeholderTextColor={colors.muted}
              selectionColor={colors.accent}
              value={description}
              onChangeText={text => {
                changeDescription(text);
                if (activeDraft.actionError) activeDraft.clearError();
              }}
              onContentSizeChange={e => {
                const nextHeight = e.nativeEvent.contentSize.height;
                if (!Number.isFinite(nextHeight) || nextHeight <= 0) return;
                setInputContentHeight(nextHeight);
                if (!description && nextHeight <= lineBaseline + 10) {
                  setEmptyInputHeight(Math.ceil(nextHeight));
                }
              }}
              editable={!blocked && active}
              showSoftInputOnFocus={!voiceSession.active}
              onPressIn={() => {
                if (voiceSession.active) voiceSession.stop();
                if (expandedFoodKey) closeExpandedFood();
              }}
              onFocus={() => {
                if (expandedFoodKey) closeExpandedFood();
              }}
              style={[styles.mealInput, { minHeight: singleLineHeight, maxHeight: maxExpandedHeight }]}
            />
          </Pressable>
        </Animated.View>
        <View style={[styles.fieldActions, styles.fieldTopAction]}>
          <Pressable accessibilityRole="button" accessibilityLabel="Open camera for meal photo or barcode" disabled={blocked} onPress={() => openCamera(meal)} onLongPress={() => openBarcode(meal)} style={styles.circle}><DoopIcon name="camera" size={19} color={colors.muted} /></Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={voiceSession.active ? 'Stop voice dictation' : 'Dictate meal by voice'} accessibilityState={{ selected: voiceSession.active }} disabled={blocked} onPress={() => voice(meal)} style={[styles.circle, voiceSession.active && styles.micActive]}><VoiceMicRing active={voiceSession.active} size={40} borderRadius={20} /><DoopIcon name="mic" size={18} color={voiceSession.active ? colors.onAccent : colors.muted} /></Pressable>
        </View>
      </Animated.View>

      {fill ? (
        <Animated.View style={[styles.stageResultsWrap, resultsTransitionStyle]}>
          <ScrollView
            ref={resultsScrollRef}
            scrollEventThrottle={16}
            onScroll={event => { resultsScrollOffsetRef.current = event.nativeEvent.contentOffset.y; }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            showsVerticalScrollIndicator={false}
            style={styles.stageResultsScroll}
            contentContainerStyle={styles.stageResultsContent}
          >
            {resultsContent}
          </ScrollView>
        </Animated.View>
      ) : (
        <Animated.View style={[styles.typing, resultsTransitionStyle]}>
          {resultsContent}
        </Animated.View>
      )}
    </>
  );

  if (fill) {
    return <View style={styles.fieldFill}>{inner}</View>;
  }
  return <RevealPanel visible direction="down">{inner}</RevealPanel>;
}

export interface MealComposerStageProps {
  composer: MealInlineComposerController;
  entries?: DiaryEntrySnapshot[] | undefined;
  subtitle?: string | undefined;
}

// An opaque stage covers the mounted diary so both opening and returning
// to the updated totals take effect on the next commit.
export function MealComposerStage({
  composer,
  entries = [],
  subtitle,
}: MealComposerStageProps) {
  const visible = Boolean(composer.fieldMeal);
  const reducedMotion = useReducedMotion();
  const { isExpanded } = useLayoutClass();
  const insets = useSafeAreaInsets();
  const stageRef = useRef<ComponentRef<typeof View> | null>(null);
  const keyboardMetricsRef = useRef<{ height: number; screenY: number }>({ height: 0, screenY: 0 });
  const [measuredOverlap, setMeasuredOverlap] = useState(0);
  const [prevVisible, setPrevVisible] = useState(visible);
  const [backPillWidth, setBackPillWidth] = useState(88);
  const [mealPickerOpen, setMealPickerOpen] = useState(false);
  const meal = composer.fieldMeal;
  const isCapturingStage = Boolean(
    composer.activeDraft.capturing
    && composer.activeDraft.capturing.meal === meal
    && composer.activeDraft.capturing.date === composer.date,
  );
  // The conversation owns the only live view, including while search is animating out.
  const inConversation = composer.conversation || isCapturingStage;
  const [settledConversation, setSettledConversation] = useState(inConversation);
  const modeProgress = useSharedValue(inConversation ? 1 : 0);
  const backVisible = inConversation && !isCapturingStage;
  const backProgress = useSharedValue(backVisible ? 1 : 0);
  const wasVisibleRef = useRef(visible);

  const updateKeyboardOverlap = useCallback(() => {
    const { height, screenY } = keyboardMetricsRef.current;
    if (height <= 0 || Platform.OS === 'web') {
      setMeasuredOverlap(0);
      return;
    }
    const node = stageRef.current;
    if (!node) return;
    node.measureInWindow((_x, y, _w, h) => {
      if (h <= 0) return;
      const windowHeight = Dimensions.get('window').height;
      const keyboardTop = screenY > 0 ? screenY : Math.max(0, windowHeight - height);
      const stageBottom = y + h;
      const overlap = Math.max(0, Math.round(stageBottom - keyboardTop));
      setMeasuredOverlap(prev => (prev === overlap ? prev : overlap));
    });
  }, []);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, event => {
      keyboardMetricsRef.current = {
        height: event.endCoordinates?.height ?? 0,
        screenY: event.endCoordinates?.screenY ?? 0,
      };
      updateKeyboardOverlap();
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      keyboardMetricsRef.current = { height: 0, screenY: 0 };
      setMeasuredOverlap(0);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [updateKeyboardOverlap]);

  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (mealPickerOpen) setMealPickerOpen(false);
    if (visible) {
      setSettledConversation(inConversation);
    }
  } else if (reducedMotion && settledConversation !== inConversation) {
    setSettledConversation(inConversation);
  }
  if ((inConversation || !visible) && mealPickerOpen) {
    setMealPickerOpen(false);
  }
  useEffect(() => {
    const opening = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    const target = inConversation ? 1 : 0;
    if (opening || reducedMotion) {
      modeProgress.set(target);
      return;
    }
    if (!visible) return;
    modeProgress.set(
      withTiming(
        target,
        { duration: 75, easing: Easing.bezier(0.22, 1, 0.36, 1) },
        finished => {
          if (finished) scheduleOnRN(setSettledConversation, target === 1);
        },
      ),
    );
  }, [inConversation, modeProgress, reducedMotion, visible]);

  useEffect(() => {
    const target = backVisible ? 1 : 0;
    if (reducedMotion || !visible) {
      backProgress.set(target);
      return;
    }
    backProgress.set(withTiming(target, { duration: 75, easing: Easing.bezier(0.22, 1, 0.36, 1) }));
  }, [backProgress, backVisible, reducedMotion, visible]);

  const backPillStyle = useAnimatedStyle(() => {
    const p = backProgress.value;
    return {
      opacity: interpolate(p, [0.15, 0.88], [0, 1], Extrapolation.CLAMP),
      transform: [
        { translateX: reducedMotion ? 0 : interpolate(p, [0, 1], [-16, 0], Extrapolation.CLAMP) },
        { scale: reducedMotion ? 1 : interpolate(p, [0, 1], [0.92, 1], Extrapolation.CLAMP) },
      ],
    };
  });
  const headerIdentityStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: interpolate(backProgress.value, [0, 1], [0, backPillWidth + 10], Extrapolation.CLAMP) }],
  }));
  const searchTitleStyle = useAnimatedStyle(() => ({
    opacity: interpolate(modeProgress.value, [0, 0.45], [1, 0], Extrapolation.CLAMP),
  }));
  const chatTitleStyle = useAnimatedStyle(() => ({
    opacity: interpolate(modeProgress.value, [0.45, 0.95], [0, 1], Extrapolation.CLAMP),
  }));

  if (!meal) return null;

  const showSearch = !inConversation || !settledConversation;
  const showChat = inConversation || settledConversation;
  const keyboardOverlap =
    !composer.voiceSession.active && !isCapturingStage
      ? measuredOverlap
      : 0;
  const maxWidth = isExpanded ? 760 : 540;

  const canSwitchMeal = !inConversation && !composer.blocked && composer.mealSections.length > 1;

  return (
    <View style={styles.stageBackdrop}>
      <View
        ref={stageRef}
        collapsable={false}
        onLayout={updateKeyboardOverlap}
        style={[
          styles.stageInner,
          {
            maxWidth,
            paddingTop: Math.max(insets.top, 8) + 6,
            paddingBottom: keyboardOverlap,
          },
        ]}
      >
        <View style={styles.stageHeader}>
          <Animated.View
            pointerEvents={backVisible ? 'auto' : 'none'}
            {...hiddenSubtreeProps(!backVisible)}
            onLayout={e => {
              const w = Math.round(e.nativeEvent.layout.width);
              if (w > 0 && w !== backPillWidth) setBackPillWidth(w);
            }}
            style={[styles.backPillWrap, backPillStyle]}
          >
            <SpringPressable
              accessibilityRole="button"
              accessibilityLabel="Back to search"
              disabled={!backVisible}
              onPress={() => {
                hapticSelection();
                composer.exitConversation();
              }}
              style={styles.backPill}
            >
              <DoopIcon name="chevronLeft" size={16} color={colors.ink} />
              <Text style={styles.backPillText}>Search</Text>
            </SpringPressable>
          </Animated.View>

          <View style={styles.stageIdentityClip}>
            <Animated.View style={[styles.stageIdentity, headerIdentityStyle]}>
              <Pressable
                accessibilityRole={canSwitchMeal ? 'button' : undefined}
                accessibilityLabel={canSwitchMeal ? `Adding to ${meal}. Tap to change meal.` : undefined}
                accessibilityState={canSwitchMeal ? { expanded: mealPickerOpen } : undefined}
                disabled={!canSwitchMeal}
                onPress={() => {
                  hapticSelection();
                  setMealPickerOpen(open => !open);
                }}
                style={({ pressed }) => [styles.stageHeaderButton, canSwitchMeal && pressed && { opacity: 0.72 }]}
              >
                <View style={styles.stageMealWell}>
                  <DoopIcon name={mealDaypartGlyph(meal)} size={16} color={colors.accent} />
                </View>
                <View style={styles.stageTitleStack}>
                  <Animated.Text
                    numberOfLines={1}
                    accessibilityRole={inConversation ? undefined : 'header'}
                    accessibilityElementsHidden={inConversation}
                    aria-hidden={inConversation}
                    style={[styles.stageTitle, searchTitleStyle]}
                  >
                    {`Adding to ${meal}`}
                  </Animated.Text>
                  <Animated.Text
                    numberOfLines={1}
                    accessibilityRole={inConversation ? 'header' : undefined}
                    accessibilityElementsHidden={!inConversation}
                    aria-hidden={!inConversation}
                    style={[styles.stageTitle, styles.stageTitleOverlay, chatTitleStyle]}
                  >
                    {meal}
                  </Animated.Text>
                </View>
                {canSwitchMeal ? (
                  <View style={mealPickerOpen ? styles.stageChevronOpen : undefined}>
                    <DoopIcon name="chevronDown" size={14} color={colors.muted} />
                  </View>
                ) : null}
              </Pressable>
            </Animated.View>
          </View>

          {subtitle ? <Text style={styles.stageSubtitle}>{subtitle}</Text> : null}
        </View>

        {canSwitchMeal ? (
          <RevealPanel visible={mealPickerOpen} direction="down" style={styles.stageMealPicker}>
            <MealDestinationPills
              meals={composer.mealSections}
              selectedMeals={[meal]}
              mode="radio"
              variant="calm"
              disabled={composer.blocked}
              onPress={nextMeal => {
                composer.setMeal(nextMeal);
                setMealPickerOpen(false);
              }}
            />
          </RevealPanel>
        ) : null}

        <View style={styles.stageBody}>
          {showSearch && (
            <View
              pointerEvents={inConversation ? 'none' : 'auto'}
              {...hiddenSubtreeProps(inConversation)}
              style={styles.modePane}
            >
              <MealComposerField
                composer={composer}
                meal={meal}
                entries={entries}
                fill
                active={!inConversation}
                modeProgress={modeProgress}
              />
            </View>
          )}
          {showChat && (
            <View
              pointerEvents={inConversation ? 'auto' : 'none'}
              {...hiddenSubtreeProps(!inConversation)}
              style={styles.modePane}
            >
              <MealConversation
                composer={composer}
                meal={meal}
                entries={entries}
                active={inConversation}
                modeProgress={modeProgress}
              />
            </View>
          )}
        </View>

        <MealComposerFooter composer={composer} visible={!isCapturingStage && composer.voiceSession.active} />
      </View>
    </View>
  );
}

export function MealComposerFooter({
  composer,
  visible,
}: {
  composer: MealInlineComposerController;
  visible?: boolean;
}) {
  const { voiceSession } = composer;
  return (
    <VoiceDock
      visible={visible ?? voiceSession.active}
      listening={voiceSession.status === 'listening'}
      level={voiceSession.level}
      onStop={voiceSession.stop}
    />
  );
}

const styles = StyleSheet.create({
  stageBackdrop: { backgroundColor: colors.ground, position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 40 },
  stageInner: { flex: 1, width: '100%', alignSelf: 'center', paddingHorizontal: SCREEN_GUTTER },
  stageHeader: { flexDirection: 'row', alignItems: 'center', gap: 9, minHeight: 40, marginBottom: 8 },
  stageHeaderButton: { flexDirection: 'row', alignItems: 'center', gap: 9, flex: 1, minWidth: 0, minHeight: 32 },
  stageChevronOpen: { transform: [{ rotate: '180deg' }] },
  stageMealPicker: { marginBottom: 8 },
  backPillWrap: { position: 'absolute', left: 0, zIndex: 2 },
  backPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 38,
    paddingLeft: 8,
    paddingRight: 12,
    borderRadius: radius.full,
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderColor: colors.border,
  },
  backPillText: { ...fontFace('bold'), color: colors.ink, fontSize: 13 },
  stageIdentityClip: { flex: 1, minWidth: 0, overflow: 'hidden' },
  stageIdentity: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  stageTitleStack: { flexShrink: 1, minWidth: 0, justifyContent: 'center' },
  stageTitleOverlay: { position: 'absolute', left: 0, right: 0 },
  stageMealWell: { width: 28, height: 28, borderRadius: 14, backgroundColor: colors.well, alignItems: 'center', justifyContent: 'center' },
  stageTitle: { ...fontFace('bold'), color: colors.ink, fontSize: 16, letterSpacing: -0.2 },
  stageSubtitle: { ...fontFace('semibold'), color: colors.muted, fontSize: 12 },
  stageBody: { flex: 1, minHeight: 0 },
  modePane: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  stageResultsWrap: { flex: 1, minHeight: 0 },
  stageResultsScroll: { flex: 1, marginTop: 8 },
  stageResultsContent: { flexGrow: 1, paddingBottom: 24 },
  stageTapOffFill: { flex: 1, minHeight: 80 },
  fieldFill: { flex: 1, minHeight: 0 },
  fieldRow: { minHeight: 48, paddingHorizontal: 11, flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  fieldRowFill: { paddingHorizontal: 0, minHeight: 44 },
  fieldTopAction: { marginTop: 2 },
  fieldTopThumb: { marginTop: 6 },
  fieldActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  circle: { width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  inlineThumbWrap: { width: 32, height: 32, borderRadius: 8, overflow: 'hidden', borderWidth: 1, borderColor: colors.border },
  inlineThumb: { width: 32, height: 32 },
  micActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  closeCircle: { backgroundColor: colors.raised },
  mealInputBox: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.r12,
    backgroundColor: colors.dock,
    overflow: 'hidden',
  },
  mealInputBoxExpanded: {
    borderRadius: radius.r16,
  },
  mealInputHit: {
    flex: 1,
  },
  measureSingleLine: {
    position: 'absolute',
    top: 0,
    left: 0,
    opacity: 0,
    minHeight: 0,
    maxHeight: undefined,
    width: undefined,
  },
  measureWrappedText: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    opacity: 0,
    minHeight: 0,
    maxHeight: undefined,
    width: undefined,
  },
  mealInput: {
    ...fontFace('semibold'),
    // Let the browser measure wrapped rows without a second focus ring inside the field.
    ...(Platform.OS === 'web' ? { fieldSizing: 'content', outline: 'none' } : {}),
    width: '100%',
    minHeight: COMPACT_PROMPT_HEIGHT,
    maxHeight: 160,
    paddingHorizontal: 10,
    paddingVertical: 10,
    color: colors.ink,
    fontSize: 16,
    lineHeight: 22,
    letterSpacing: -0.16,
  },
  typing: { gap: 6, marginTop: 6, marginBottom: 8 },
  draftRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.r12,
  },
  draftAction: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    minHeight: SPARKLE_SLOT_HEIGHT,
  },
  draftLabel: { ...fontFace('semibold'), flex: 1, color: colors.ink, fontSize: 14 },
  draftDisabled: { opacity: 0.55 },
  draftHighlight: { color: colors.accent },
  draftDivider: { width: 1, height: 18, backgroundColor: colors.border },
  resumeAction: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '46%',
    gap: 4,
    paddingLeft: 14,
    paddingRight: 10,
    minHeight: SPARKLE_SLOT_HEIGHT,
  },
  resumeLabel: { ...fontFace('semibold'), flexShrink: 1, color: colors.ink, fontSize: 13 },
  sparkleSlot: { minHeight: SPARKLE_SLOT_HEIGHT, justifyContent: 'center' },
  sparkleHint: { height: SPARKLE_SLOT_HEIGHT, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderRadius: radius.r12, borderWidth: 1, borderColor: colors.hairline },
  sparkleHintText: { ...fontFace('medium'), flex: 1, color: colors.muted, fontSize: 12 },
  resultsStatus: { marginTop: 12 },
  resultsDimmed: { opacity: 0.45 },
  resultsEmptyState: { gap: 10, paddingTop: 14 },
  resultsBox: { height: PAGER_BODY_HEIGHT + PAGER_FOOTER_HEIGHT, overflow: 'hidden' },
  resultsBoxFill: { flex: 1, minHeight: 0, overflow: 'hidden' },
  resultsBody: { height: PAGER_BODY_HEIGHT },
  resultsBodyFill: { flex: 1, minHeight: 0 },
  resultsState: { flex: 1, justifyContent: 'center', paddingVertical: 8 },
  emptyArtworkHit: { flex: 1 },
  emptyArtwork: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  pagerScroll: { height: PAGER_BODY_HEIGHT },
  pagerScrollFill: { flex: 1 },
  pagerDimmed: { opacity: 0.45 },
  pagerPage: { height: PAGER_BODY_HEIGHT },
  pagerPageFill: { flex: 1 },
  pagerPageFillContent: { flexGrow: 1 },
  pagerEmptyFill: { flex: 1 },
  pagerPageFull: { width: '100%' },
  pagerFooter: { height: PAGER_FOOTER_HEIGHT, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  pagerMeta: { ...fontFace('medium'), ...tabularNums, fontSize: 11, color: colors.muted },
  pagerDots: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  pagerDot: { width: 5, height: 5, borderRadius: 2.5, backgroundColor: colors.border, opacity: 0.65 },
  pagerDotActive: { width: 14, backgroundColor: colors.accent, opacity: 1 },
  pagerNav: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  pagerNavBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 16 },
  pagerNavDisabled: { opacity: 0.3 },
  pagerCount: { ...fontFace('semibold'), ...tabularNums, fontSize: 11, color: colors.muted, minWidth: 26, textAlign: 'center' },
  pagerHint: { ...fontFace('medium'), fontSize: 11, color: colors.muted, opacity: 0.75, flexShrink: 1 },
  result: { height: RESULT_ROW_HEIGHT, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 4, borderRadius: radius.r8, borderBottomWidth: 1, borderBottomColor: colors.hairline },
  resultFill: { height: FILL_RESULT_ROW_HEIGHT },
  resultPressed: { backgroundColor: 'rgba(122,162,247,0.12)' },
  resultGlyph: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, borderStyle: 'dashed', borderColor: 'rgba(65,72,104,0.75)', alignItems: 'center', justifyContent: 'center' },
  resultCopy: { flex: 1, minWidth: 0, gap: 2, paddingVertical: 6 },
  resultName: { ...fontFace('semibold'), color: colors.ink, fontSize: 14 },
  resultMeta: { ...fontFace('medium'), color: colors.muted, fontSize: 11 },
  resultLogged: { ...fontFace('semibold'), color: colors.success },
  resultEnergy: { ...fontFace('semibold'), fontVariant: [...tabularNums.fontVariant], color: colors.ink, fontSize: 14 },
  resultTrailing: { width: 18, alignItems: 'center', justifyContent: 'center', opacity: 0.55 },
  fieldOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingTop: 8 },
  correctionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingHorizontal: 4, paddingBottom: 4 },
  correctionText: { flex: 1, color: colors.muted, ...fontFace(), fontSize: 12 },
  correctionTerm: { color: colors.ink, ...fontFace('semibold') },
  correctionAction: { paddingVertical: 2, paddingHorizontal: 6 },
  correctionActionText: { color: colors.accent, ...fontFace('semibold'), fontSize: 12 },
});
