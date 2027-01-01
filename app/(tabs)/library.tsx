import { MealProfiler } from '../../src/ui/MealProfiler';
import type { ComponentRef } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useActiveDraft, useAIStatus, useAppRuntime, useResourceRevision, useAsyncResource } from '../../src/app/AppRuntimeContext';
import { looksLikeMultiFoodCapture } from '../../src/ai';
import { localDate, mealsForDay, parseRouteDate } from '../../src/app/controller';
import { foodRecordSchema, type FoodRecord } from '../../src/domain';
import { foodKey } from '../../src/storage';
import type { SearchCandidate } from '../../src/catalog';
import { UndoToast } from '../../src/ui/components/Diary';
import { FoodRow, FoodSearchSections, FoodSectionLabel, kindOf, NewCustomFood, useLibrarySharedContext, usePaginatedFoodSearch, type FoodAddSubmission } from '../../src/ui/components/FoodSearch';
import { packPrompt } from '../../src/ui/foodLabels';
import { isCalorieSearchQuery, isStaleQueryResults, parsePinIdList, reconcileExpandedFoodKey, type HoistedPortionDraft, type SessionGuardedAddResult } from '../../src/ui/components/foodSearchState';
import { DoopIcon, mealDaypartGlyph } from '../../src/ui/components/DoopIcons';
import { AnchoredPopover, measurePopoverAnchor, type PopoverAnchor } from '../../src/ui/components/doop/HistoryControls';
import { setPendingMealInput, SparklePromptRow, useScrollAboveKeyboard, useVoiceDictation, VoiceDock, VoiceMicRing } from '../../src/ui/components/capture';
import { ErrorMessage, Muted, NoticePill, useKeyboardHeight, useTimedNotice } from '../../src/ui/components/primitives';
import { useAbandonOnTabPress } from '../../src/ui/components/tabAbandon';
import { hapticSelection, hapticSuccess } from '../../src/ui/haptics';
import { colors, fontFace, radius, SCREEN_GUTTER, useLayoutClass } from '../../src/ui/tokens';

export default function Library() {
  const params = useLocalSearchParams<{ meal?: string; q?: string; date?: string; filter?: 'Meals' }>();
  const { controller } = useAppRuntime();
  const revision = useResourceRevision('library', 'packs', 'diary');
  const ai = useAIStatus();
  const activeDraft = useActiveDraft();
  const todayIso = localDate();
  const targetDate = parseRouteDate(params.date) ?? todayIso;
  const { sharedContext, error: sharedError, preferences } = useLibrarySharedContext(targetDate);
  const { meals, energyUnit } = sharedContext;
  const requestedMeal = params.meal?.trim();
  const meal = requestedMeal || meals[0] || 'Breakfast';
  const chooserMeals = mealsForDay(meals, [], [meal]);
  const [query, setQuery] = useState(params.q ?? '');
  const queryRef = useRef(params.q ?? '');
  const setQueryTracked = useCallback((next: string) => {
    queryRef.current = next;
    setQuery(next);
  }, []);
  const [exactQueryOverride, setExactQueryOverride] = useState<string | null>(null);
  const [lastParamQ, setLastParamQ] = useState(params.q);
  if (params.q !== lastParamQ) {
    setLastParamQ(params.q);
    if (params.q !== undefined) {
      setQuery(params.q);
      setExactQueryOverride(null);
    }
  }
  useEffect(() => {
    queryRef.current = query;
  }, [query]);
  const [focused, setFocused] = useState(false);
  const [filter, setFilter] = useState<string>(params.filter ?? 'All');
  const [lastFilterParam, setLastFilterParam] = useState(params.filter);
  if (lastFilterParam !== params.filter) {
    setLastFilterParam(params.filter);
    if (params.filter === 'Meals') setFilter('Meals');
  }
  const [chooserAnchor, setChooserAnchor] = useState<PopoverAnchor | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState<HoistedPortionDraft | null>(null);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const [customFoodOpen, setCustomFoodOpen] = useState(false);
  const [notice, setNotice] = useTimedNotice();
  const collapseExpanded = useCallback(() => {
    setExpanded(null);
    setEditorDraft(null);
    setSubmitError(null);
  }, []);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const mealControlRef = useRef<ComponentRef<typeof View> | null>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const scrollOffsetRef = useRef(0);
  const keyboardHeight = useKeyboardHeight();
  const ensureVisible = useScrollAboveKeyboard(scrollRef, scrollOffsetRef);
  const voiceSession = useVoiceDictation({
    onText: next => {
      collapseExpanded();
      setQueryTracked(next);
    },
    onError: message => setNotice(message),
  });
  const cancelVoice = voiceSession.cancel;
  useEffect(() => {
    if (!voiceSession.active) return;
    input.current?.blur();
    Keyboard.dismiss();
    if (Platform.OS === 'web') return;
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      input.current?.blur();
      Keyboard.dismiss();
    });
    return () => sub.remove();
  }, [voiceSession.active]);
  useFocusEffect(useCallback(() => () => cancelVoice(), [cancelVoice]));
  useAbandonOnTabPress(() => {
    cancelVoice();
    collapseExpanded();
    setChooserAnchor(null);
    setCustomFoodOpen(false);
    Keyboard.dismiss();
  });
  const { isExpanded } = useLayoutClass();
  const prompt = packPrompt(controller.deps.catalog.listMountedPacks());
  const searchKind = filter === 'Meals' ? 'meal' : filter === 'Foods' ? 'food' : 'all';
  const disableTypoCorrection = exactQueryOverride !== null && exactQueryOverride === query.trim();
  const search = usePaginatedFoodSearch(query, { kind: searchKind, disableTypoCorrection });
  const resting = useAsyncResource(useCallback(async () => {
    void revision;
    const [foodsRes, savedRes, recentRes, pinnedRowRes, pinnedFoodsRowRes] = await Promise.allSettled([
      controller.deps.library.listCustomFoods(),
      controller.listMealTemplates(),
      controller.deps.userDb.getAllAsync<{ food_json: string }>(`
        SELECT json_extract(snapshot_json, '$.food') AS food_json
        FROM diary_entries WHERE draft_state='confirmed' ORDER BY occurred_at DESC LIMIT 120`),
      controller.deps.userDb.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryVisualPins'),
      controller.deps.userDb.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryPinnedFoods'),
    ]);
    const foods = foodsRes.status === 'fulfilled' ? foodsRes.value : [];
    const saved = savedRes.status === 'fulfilled' ? savedRes.value : [];
    const recent = recentRes.status === 'fulfilled' ? recentRes.value : [];
    const recentFoods = [...new Set(recent.map(row => row.food_json))].flatMap(json => {
      try {
        const parsed = foodRecordSchema.safeParse(JSON.parse(json));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    });
    const parsedPins = pinnedRowRes.status === 'fulfilled'
      ? parsePinIdList(pinnedRowRes.value?.value_json)
      : { pinIds: new Set<string>(), valid: false };
    const pinnedIds = parsedPins.pinIds;
    const pinnedFoods: FoodRecord[] = [];
    if (pinnedFoodsRowRes.status === 'fulfilled' && pinnedFoodsRowRes.value?.value_json) {
      try {
        const raw = JSON.parse(pinnedFoodsRowRes.value.value_json);
        if (Array.isArray(raw)) {
          for (const item of raw) {
            const parsed = foodRecordSchema.safeParse(item);
            if (parsed.success) pinnedFoods.push(parsed.data);
          }
        }
      } catch {
        // Ignore malformed cached pinned foods without hiding usable Library items.
      }
    }
    const records = await controller.deps.catalog.resolveLibraryFoods(
      foods, saved, pinnedFoods, recentFoods.filter(food => kindOf(food) !== 'meal'),
    );
    const all = records.map<SearchCandidate>((food, withinPackRank) => ({
      food, bucket: food.source_pack_id ? 'database' : 'yours', sourceLabel: food.source_pack_id ?? 'Yours',
      packPriority: 0, matchTier: 0, prepStateMatch: true, withinPackRank, matchedAlias: null,
    }));
    const savedPins = new Set(saved.filter(item => item.pinned).map(item => 'meal:' + item.id));
    const isPinned = (candidate: SearchCandidate) => pinnedIds.has(foodKey(candidate.food)) || savedPins.has(candidate.food.id);
    return {
      pinned: all.filter(isPinned),
      rest: all.filter(candidate => !isPinned(candidate)),
    };
  }, [controller, revision]), undefined, !query.trim());
  const matchesFilter = useCallback(
    ({ food }: SearchCandidate) => filter === 'All' || (filter === 'Meals' ? kindOf(food) === 'meal' : kindOf(food) === 'food'),
    [filter],
  );
  const yours = search.yours;
  const database = search.database;
  const hasMoreYours = search.hasMoreYours;
  const hasMoreDatabase = search.hasMoreDatabase;
  const pinnedItems = useMemo(() => (resting.value?.pinned ?? []).filter(matchesFilter), [matchesFilter, resting.value?.pinned]);
  const likelyItems = useMemo(() => (resting.value?.rest ?? []).filter(matchesFilter), [matchesFilter, resting.value?.rest]);
  const restingItems = useMemo(() => [...pinnedItems, ...likelyItems], [pinnedItems, likelyItems]);
  const totalResting = restingItems.length;
  const trimmedQuery = query.trim();
  const typing = trimmedQuery.length > 0;
  const staleQuery = isStaleQueryResults(search.scopeKey, search.key, search.debouncing);
  const initialSearchLoading = staleQuery || (search.loading && !search.loadingMore);
  const isCalorieSearch = isCalorieSearchQuery(trimmedQuery, energyUnit);
  const visibleSearchKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const item of yours.slice(0, search.disclosure.yoursLimit)) keys.add(foodKey(item.food));
    for (const item of database.slice(0, search.disclosure.databaseLimit)) keys.add(foodKey(item.food));
    return keys;
  }, [database, search.disclosure.databaseLimit, search.disclosure.yoursLimit, yours]);
  const activeSearchExpanded = useMemo(
    () => reconcileExpandedFoodKey(expanded, visibleSearchKeys, staleQuery),
    [expanded, staleQuery, visibleSearchKeys],
  );
  if (typing && !initialSearchLoading && expanded && !visibleSearchKeys.has(expanded)) {
    setExpanded(null);
  }
  const dismissInline = () => {
    collapseExpanded();
    setCustomFoodOpen(false);
    Keyboard.dismiss();
  };
  const hasInlineOpen = Boolean(typing ? activeSearchExpanded : expanded) || customFoodOpen;
  const toggleRowKey = useCallback((key: string) => {
    if (typing && staleQuery) return;
    Keyboard.dismiss();
    setCustomFoodOpen(false);
    setEditorDraft(null);
    setSubmitError(null);
    setExpanded(old => (old === key ? null : key));
  }, [staleQuery, typing]);
  const closeRowKey = useCallback((key: string) => {
    setEditorDraft(null);
    setSubmitError(null);
    setExpanded(old => (old === key ? null : old));
  }, []);
  const submitRestingAdd = useCallback(async (payload: FoodAddSubmission): Promise<SessionGuardedAddResult> => {
    if (submittingRef.current) return { committed: false, error: null };
    const key = foodKey(payload.food);
    submittingRef.current = true;
    setSubmittingKey(key);
    setSubmitError(null);
    try {
      await controller.confirmToMeals(payload);
      hapticSuccess();
      setEditorDraft(null);
      setExpanded(old => (old === key ? null : old));
      return { committed: true, error: null };
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setSubmitError(message);
      return { committed: false, error: message };
    } finally {
      submittingRef.current = false;
      setSubmittingKey(null);
    }
  }, [controller]);
  const renderRow = (candidate: SearchCandidate) => {
    const key = foodKey(candidate.food);
    const isRowExpanded = expanded === key;
    return (
      <FoodRow
        key={key}
        candidate={candidate}
        meal={meal}
        date={targetDate}
        searchResult={typing}
        shared={sharedContext}
        allowSwipeToPin
        expanded={isRowExpanded}
        disabled={submittingKey === key}
        hoistedDraft={isRowExpanded ? editorDraft : undefined}
        onHoistedDraftChange={isRowExpanded ? setEditorDraft : undefined}
        onSubmitAdd={submitRestingAdd}
        onEnsureVisible={ensureVisible}
        onClose={closeRowKey}
        onToggle={toggleRowKey}
      />
    );
  };
  return <MealProfiler screen="library" open={hasInlineOpen} entries={sharedContext.entriesByFoodKey}>
  <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
    <FlatList<SearchCandidate>
      ref={list => { scrollRef.current = list?.getNativeScrollRef() as ComponentRef<typeof ScrollView> | null; }}
      data={typing ? [] : restingItems}
      initialNumToRender={7}
      maxToRenderPerBatch={3}
      windowSize={3}
      keyExtractor={item => foodKey(item.food)}
      renderItem={({ item, index }) => <>
        {index === 0 && pinnedItems.length > 0 && <FoodSectionLabel label="Pinned" onPress={hasInlineOpen ? dismissInline : undefined} />}
        {index === pinnedItems.length && <FoodSectionLabel label={filter === 'Meals' ? 'Saved meals' : 'Suggested for you'} onPress={hasInlineOpen ? dismissInline : undefined} />}
        {renderRow(item)}
      </>}
      scrollEventThrottle={16}
      onScroll={event => { scrollOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[
        styles.content,
        { maxWidth: isExpanded ? 760 : 540 },
        keyboardHeight > 0 && { paddingBottom: 36 + keyboardHeight },
      ]}
      ListHeaderComponent={<>
      <View style={styles.searchRow}>
        <View style={[styles.search, (typing || focused || voiceSession.active) && styles.searchActive]}>
          <DoopIcon name="search" size={18} color={colors.muted} />
          <TextInput ref={input} accessibilityLabel="Search library" placeholder="Search" placeholderTextColor={colors.muted} value={query}
            onChangeText={next => { search.markInput(next.trim()); collapseExpanded(); setQueryTracked(next); }} showSoftInputOnFocus={!voiceSession.active} onPressIn={() => { if (voiceSession.active) voiceSession.stop(); }} onFocus={() => { setChooserAnchor(null); setFocused(true); }} onBlur={() => setFocused(false)} autoCapitalize="none" autoCorrect={false} style={styles.input} />
          {typing && <Pressable accessibilityRole="button" accessibilityLabel="Clear search" onPress={() => { voiceSession.cancel(); collapseExpanded(); setQueryTracked(''); input.current?.focus(); }} style={styles.clear}><DoopIcon name="close" size={16} color={colors.muted} /></Pressable>}
          <View style={styles.capturePair}>
            <Pressable accessibilityRole="button" accessibilityLabel="Open camera for barcode or photo" onPress={() => { voiceSession.cancel(); router.push({ pathname: '/barcode', params: { meal, date: targetDate, mode: 'barcode', returnTo: 'library' } }); }} style={styles.captureHit}><DoopIcon name="camera" size={20} color={colors.muted} /></Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel={voiceSession.active ? 'Stop voice dictation' : 'Search by voice'} accessibilityState={{ selected: voiceSession.active }} onPress={() => { if (voiceSession.active) voiceSession.stop(); else { setNotice(''); input.current?.blur(); Keyboard.dismiss(); void voiceSession.start(() => queryRef.current); } }} style={styles.captureHit}><View style={[styles.micWrap, voiceSession.active && styles.micActive]}><VoiceMicRing active={voiceSession.active} size={34} borderRadius={17} /><DoopIcon name="mic" size={20} color={voiceSession.active ? colors.onAccent : colors.muted} /></View></Pressable>
          </View>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Settings" onPress={() => { voiceSession.cancel(); router.push('/settings'); }} style={styles.gear}><DoopIcon name="settings" size={22} color={colors.muted} /></Pressable>
      </View>
      <NoticePill message={notice} onDismiss={() => setNotice('')} style={{ marginTop: 8 }} />
      <View style={styles.filtersRow}>
        <View style={styles.filters}>{['All', 'Foods', 'Meals'].map(value => {
          const active = filter === value;
          return <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: active }} onPress={() => { if (!active) hapticSelection(); collapseExpanded(); setCustomFoodOpen(false); setChooserAnchor(null); setFilter(value); if (params.filter) router.setParams({ filter: undefined }); }} style={styles.filterHit}>
            <View style={[styles.filterTab, active && styles.filterTabActive]}><Text style={[styles.filterText, active && styles.filterTextActive]}>{value}</Text></View>
          </Pressable>;
        })}</View>
        <View ref={mealControlRef} collapsable={false} style={styles.mealControlWrap}>
          <Pressable accessibilityRole="button" accessibilityLabel={'Destination ' + meal} accessibilityState={{ expanded: Boolean(chooserAnchor) }} onPress={() => { hapticSelection(); Keyboard.dismiss(); if (chooserAnchor) setChooserAnchor(null); else measurePopoverAnchor(mealControlRef.current, setChooserAnchor); }} style={styles.mealControl}>
            <DoopIcon name={mealDaypartGlyph(meal)} size={18} color={colors.muted} strokeWidth={1.5} /><Text numberOfLines={1} style={styles.mealName}>{meal}</Text><DoopIcon name="chevronDown" size={14} color={colors.muted} />
          </Pressable>
        </View>
      </View>
      {filter === 'Meals' && <Pressable accessibilityRole="link" onPress={() => router.push({ pathname: '/meals/new', params: { meal, date: targetDate } })} style={styles.newMealLink}><Text style={styles.linkText}>+ New meal</Text></Pressable>}
      {looksLikeMultiFoodCapture(query) && <SparklePromptRow summary={query.trim()} actionLabel="Draft with AI" busy={activeDraft.busy} disabled={ai.loading || !ai.value} onPress={() => {
        voiceSession.cancel();
        Keyboard.dismiss();
        setPendingMealInput({
          text: query,
          meal,
          date: targetDate,
          returnTab: targetDate === todayIso ? 'today' : 'history',
          autoSubmit: true,
        });
        if (targetDate !== todayIso) router.push({ pathname: '/(tabs)/history', params: { date: targetDate } });
        else router.push('/(tabs)');
      }} />}
      <ErrorMessage message={submitError ?? search.error ?? resting.error ?? sharedError ?? preferences.error ?? ai.error ?? activeDraft.error} />
      {typing ? <>
        {!staleQuery && search.correctedQuery && !disableTypoCorrection && (
          <View style={styles.correctionRow}>
            <Text style={styles.correctionText} numberOfLines={1}>
              Showing results for <Text style={styles.correctionTerm}>{search.correctedQuery}</Text>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Search literally for ${trimmedQuery}`}
              onPress={() => setExactQueryOverride(trimmedQuery)}
              style={styles.correctionAction}
            >
              <Text style={styles.correctionActionText}>Search exact</Text>
            </Pressable>
          </View>
        )}
        <View
          pointerEvents={staleQuery ? 'none' : 'auto'}
          style={staleQuery && (yours.length > 0 || database.length > 0) ? styles.resultsDimmed : undefined}
        >
          <FoodSearchSections
            query={search.scopeKey}
            yours={yours}
            database={database}
            hasMoreYours={hasMoreYours}
            hasMoreDatabase={hasMoreDatabase}
            disclosure={search.disclosure}
            disclosureConfig={search.config}
            onShowMore={search.showMore}
            loadingBucket={search.loadingBucket}
            failedRequest={search.failedRequest}
            failedPackIds={search.failedPackIds}
            meal={meal}
            date={targetDate}
            shared={sharedContext}
            allowSwipeToPin
            expandedKey={activeSearchExpanded}
            preferDefaultPortion={isCalorieSearch}
            requestedQuantity={search.requestedQuantity}
            disabled={staleQuery}
            onToggleKey={toggleRowKey}
            onCloseKey={closeRowKey}
            onDismissInline={hasInlineOpen && !staleQuery ? dismissInline : undefined}
            onEnsureVisible={ensureVisible}
          />
        </View>
        {initialSearchLoading && !yours.length && !database.length && <Muted>Searching local foods…</Muted>}
        {!initialSearchLoading && !yours.length && !database.length && <View style={{ gap: 8 }}>
          <Muted>{filter === 'Meals' ? 'No matching meals.' : 'No matching foods.'}</Muted>
          {prompt && filter !== 'Meals' && <Pressable accessibilityRole="link" onPress={() => router.push({ pathname: '/settings', params: { section: 'databases' } })} style={styles.newMealLink}>
            <Text style={styles.linkText}>{prompt.action} →</Text>
          </Pressable>}
        </View>}
      </> : null}
      </>}
      ListFooterComponent={<>
      {!typing && <>
        {(resting.value || !resting.loading) && totalResting === 0 && <Muted style={styles.emptyNote}>{filter === 'Meals' ? 'No saved meals yet.' : prompt?.message ?? 'Search for a food or add your own.'}</Muted>}
        {prompt && filter !== 'Meals' && <Pressable accessibilityRole="link" onPress={() => router.push({ pathname: '/settings', params: { section: 'databases' } })} style={styles.newMealLink}>
          <Text style={styles.linkText}>{prompt.action} →</Text>
        </Pressable>}
        {filter !== 'Meals' && <View style={styles.create}><NewCustomFood key={energyUnit} open={customFoodOpen} onOpenChange={open => { if (open) collapseExpanded(); setCustomFoodOpen(open); }} onEnsureVisible={ensureVisible} /></View>}
      </>}
      {hasInlineOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss active food editor"
          onPress={dismissInline}
          style={styles.emptyTapOff}
        />
      ) : null}
      </>}
    />
    <AnchoredPopover anchor={chooserAnchor} onClose={() => setChooserAnchor(null)} width={196} label="Destination meal">
      <View style={styles.chooser}>
        {chooserMeals.map(value => (
          <Pressable
            key={value}
            accessibilityRole="button"
            accessibilityState={{ selected: meal === value }}
            onPress={() => {
              hapticSelection();
              router.setParams({ meal: value });
              setChooserAnchor(null);
            }}
            style={[styles.mealOption, meal === value && styles.chooserActive]}
          >
            <Text style={[styles.optionText, meal === value && styles.accent]}>{value}</Text>
            {meal === value && <DoopIcon name="check" size={12} color={colors.accent} />}
          </Pressable>
        ))}
      </View>
    </AnchoredPopover>
    <View pointerEvents="box-none" style={styles.toast}><UndoToast /></View>
    <VoiceDock visible={voiceSession.active} listening={voiceSession.status === 'listening'} level={voiceSession.level} onStop={voiceSession.stop} flushMarginHorizontal={0} flushMarginBottom={0} />
  </SafeAreaView>
  </MealProfiler>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.ground },
  content: { flexGrow: 1, width: '100%', alignSelf: 'center', paddingHorizontal: SCREEN_GUTTER, paddingTop: 8, paddingBottom: 36 },
  emptyTapOff: { flex: 1, minHeight: 80 },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  search: { flex: 1, minWidth: 0, height: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 14, paddingRight: 4, borderWidth: 1, borderColor: colors.hairline, borderRadius: radius.r16, backgroundColor: colors.surface },
  searchActive: { borderColor: colors.accent },
  input: { flex: 1, minWidth: 0, padding: 0, height: 44, color: colors.ink, ...fontFace('medium'), fontSize: 16, ...(Platform.OS === 'web' ? { outlineWidth: 0 } : null) },
  capturePair: { flexDirection: 'row', alignItems: 'center' },
  captureHit: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  micWrap: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  micActive: { backgroundColor: colors.accent },
  clear: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  gear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  filtersRow: { height: 48, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 6, gap: 10, zIndex: 30 },
  filters: { flexDirection: 'row', alignItems: 'center', gap: 20, flexShrink: 1 },
  filterHit: { height: 48, justifyContent: 'center' },
  filterTab: { paddingTop: 10, paddingBottom: 8, borderBottomWidth: 2, borderBottomColor: 'transparent' },
  filterTabActive: { borderBottomColor: colors.accent },
  filterText: { color: colors.muted, ...fontFace('semibold'), fontSize: 15 },
  filterTextActive: { color: colors.ink },
  accent: { color: colors.accent },
  mealControlWrap: { flexShrink: 1 },
  mealControl: { height: 48, flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
  mealName: { ...fontFace('semibold'), fontSize: 15, color: colors.ink, flexShrink: 1 },
  chooser: { flexDirection: 'row', flexWrap: 'wrap', padding: 6, gap: 4 },
  chooserActive: { backgroundColor: 'rgba(122,162,247,0.16)' },
  mealOption: { width: '48%', height: 44, borderRadius: radius.r8, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  optionText: { ...fontFace('semibold'), fontSize: 11, color: colors.ink },
  emptyNote: { marginTop: 12 },
  correctionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 10, paddingHorizontal: 2 },
  correctionText: { flex: 1, color: colors.muted, ...fontFace(), fontSize: 13 },
  correctionTerm: { color: colors.ink, ...fontFace('semibold') },
  correctionAction: { paddingVertical: 4, paddingHorizontal: 8 },
  correctionActionText: { color: colors.accent, ...fontFace('semibold'), fontSize: 13 },
  resultsDimmed: { opacity: 0.45 },
  create: { marginTop: 20 },
  newMealLink: { minHeight: 44, justifyContent: 'center', borderBottomWidth: 1, borderBottomColor: colors.hairline },
  linkText: { ...fontFace('semibold'), color: colors.accent, fontSize: 13 },
  toast: { position: 'absolute', left: SCREEN_GUTTER, right: SCREEN_GUTTER, bottom: 8 },
});
