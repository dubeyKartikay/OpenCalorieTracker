import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import type { DiaryEntrySnapshot } from '../../../domain';
import { hapticMedium, hapticWarning } from '../../haptics';
import { colors, fontFace, radius } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { ErrorMessage } from '../primitives';
import { AICaptureLoadingCard, DraftStatus, Turn, useRetainedLiveCapture } from './DraftActivity';
import { DraftButtonFill, DraftReveal, hiddenSubtreeProps, SpringPressable } from './DraftMotion';
import { ingredientDelay } from './draftLayoutMath';
import { MealActiveDraftBlock, isDraftForMeal } from './MealDraftSection';
import type { MealInlineComposerController } from './MealInlineComposer';
import { VoiceMicRing } from './VoiceDock';

export function MealConversation({
  composer,
  meal,
  entries,
  active = true,
  modeProgress,
}: {
  composer: MealInlineComposerController;
  meal: string;
  entries: DiaryEntrySnapshot[];
  active?: boolean;
  modeProgress?: SharedValue<number> | undefined;
}) {
  const { inputRef, date, unit, revisionText, photo, shareError, ai, activeDraft, voiceError, blocked, changeRevisionText, closeField } = composer;
  const draft = !photo && isDraftForMeal(activeDraft.draft, meal, date) ? activeDraft.draft : null;
  const capture = activeDraft.capturing?.meal === meal && activeDraft.capturing.date === date ? activeDraft.capturing : null;
  const error = activeDraft.actionError?.meal === meal && activeDraft.actionError.date === date ? activeDraft.actionError : null;
  const [height, setHeight] = useState(0);
  const [focused, setFocused] = useState(false);
  const [saved, setSaved] = useState<{ name: string; proposal: typeof draft } | null>(null);
  const reduced = useReducedMotion();
  const feed = useRef<ComponentRef<typeof ScrollView>>(null);
  const [available, setAvailable] = useState(0);
  const ready = error?.code !== 'plan_ineligible' && !blocked && !ai.loading && !!ai.value && !!draft && !!revisionText.trim();
  const turnCount = draft?.turns.length ?? 0;
  // Retain the live tool views across both success and failure until queued search reels
  // settle. Explicit Stop (`status === 'cancelled'`) and Reduced Motion release immediately.
  const { live, finishing, matchedOutcome, started, release } = useRetainedLiveCapture({
    capture,
    outcome: activeDraft.lastCaptureOutcome,
    reduced,
    onReleased: released => {
      if (released?.status === 'failed' && !released.revision) {
        composer.setConversation(false);
      }
    },
  });
  const visibleError = shareError ?? (!live ? ((!draft || error?.operation === 'capture' ? error?.message : null) ?? voiceError ?? ai.error) : null);
  const turns = live
    ? (live.revision
      ? (finishing && matchedOutcome?.status === 'succeeded' ? draft?.turns.slice(0, -1) : draft?.turns)
      : undefined)
    : draft?.turns;
  const statusStyle = useAnimatedStyle(() => ({ opacity: withTiming(finishing ? 0 : 1, { duration: 180 }) }));

  const prevErrorRef = useRef<string | null>(visibleError);
  useEffect(() => {
    if (visibleError && visibleError !== prevErrorRef.current) hapticWarning();
    prevErrorRef.current = visibleError;
  }, [visibleError]);

  const follow = useRef(true);
  useEffect(() => { if (started !== undefined) follow.current = true; }, [started]);

  const feedTransitionStyle = useAnimatedStyle(() => {
    if (!modeProgress) return {};
    const p = modeProgress.value;
    return {
      opacity: interpolate(p, [0.48, 0.96], [0, 1], Extrapolation.CLAMP),
      transform: [
        { translateY: reduced ? 0 : interpolate(p, [0, 1], [22, 0], Extrapolation.CLAMP) },
      ],
    };
  });

  const dockTransitionStyle = useAnimatedStyle(() => {
    if (!modeProgress) return {};
    const p = modeProgress.value;
    return {
      opacity: interpolate(p, [0.14, 0.8], [0, 1], Extrapolation.CLAMP),
      transform: [
        { translateY: reduced ? 0 : interpolate(p, [0, 1], [72, 0], Extrapolation.CLAMP) },
        { scale: reduced ? 1 : interpolate(p, [0, 1], [0.96, 1], Extrapolation.CLAMP) },
      ],
    };
  });

  const maxHeight = Math.max(46, Math.min(184, available - 98));
  return (
    <View style={styles.body} onLayout={e => setAvailable(e.nativeEvent.layout.height)}>
      <Animated.View style={[styles.body, feedTransitionStyle]}>
        <ScrollView
          ref={feed}
          style={styles.body}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          onScrollBeginDrag={() => { follow.current = false; }}
          onContentSizeChange={() => {
            if (live && follow.current) feed.current?.scrollToEnd({ animated: !reduced });
          }}
        >
          {turns?.map((turn, index) => <Turn key={index} turn={turn} unit={unit} />)}
          {live ? (
            <AICaptureLoadingCard key={live.started} capture={live} unit={unit} onFinished={finishing ? release : undefined} />
          ) : draft ? (
            <View key={turnCount} onLayout={event => {
              if (!follow.current) return;
              follow.current = false;
              // Start at the heading even when the ingredients exceed one screen.
              feed.current?.scrollTo({ y: event.nativeEvent.layout.y, animated: !reduced });
            }}>
              <DraftReveal delay={95} duration={540}>
                <MealActiveDraftBlock embedded meal={meal} date={date} energyUnit={unit}
                  entries={entries.filter(entry => entry.meal === meal)} blocked={blocked}
                  onMealChanged={composer.setMeal}
                  onClosed={closeField} onSavedAsMeal={name => {
                    setSaved({ name, proposal: draft });
                    requestAnimationFrame(() => feed.current?.scrollToEnd({ animated: !reduced }));
                  }} />
                {saved?.proposal === draft && <DraftReveal><Text style={styles.saved}>Saved · {saved.name}</Text></DraftReveal>}
              </DraftReveal>
            </View>
          ) : null}
        </ScrollView>
        {live && (
          <Animated.View style={[styles.statusDock, statusStyle]} pointerEvents={finishing ? 'none' : 'auto'}
            {...hiddenSubtreeProps(finishing)}>
            <DraftReveal duration={300}><DraftStatus capture={live} onCancel={composer.cancelDraftCapture} /></DraftReveal>
          </Animated.View>
        )}
      </Animated.View>
      {visibleError && <DraftReveal><ErrorMessage message={visibleError} /></DraftReveal>}
      <Animated.View style={dockTransitionStyle}>
        {!live && draft ? (
          <DraftReveal delay={ingredientDelay(draft.proposal.items.length) + 230}>
            <View style={[styles.dock, focused && styles.dockFocused]}>
              <TextInput
                ref={node => {
                  if (active) inputRef.current = node;
                }}
                key={turnCount}
                multiline
                numberOfLines={1}
                accessibilityLabel="Revise draft"
                placeholder="What would you change?"
                placeholderTextColor={colors.muted}
                value={revisionText}
                editable={!blocked && active}
                showSoftInputOnFocus={!composer.voiceSession.active}
                onPressIn={() => {
                  if (composer.voiceSession.active) composer.voiceSession.stop();
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onChangeText={text => { changeRevisionText(text); if (error) activeDraft.clearError(); }}
                onContentSizeChange={e => setHeight(e.nativeEvent.contentSize.height)}
                submitBehavior="newline"
                textAlignVertical="top"
                style={[styles.input, { height: Math.min(maxHeight, Math.max(28, revisionText ? height : 0)) }]}
              />
              <View style={styles.row}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={composer.voiceSession.active ? 'Stop voice dictation' : 'Dictate revision'}
                  accessibilityState={{ selected: composer.voiceSession.active }}
                  disabled={blocked}
                  style={[styles.mic, composer.voiceSession.active && styles.micActive]}
                  onPress={() => composer.voice(meal)}
                >
                  <VoiceMicRing active={composer.voiceSession.active} size={42} borderRadius={21} />
                  <DoopIcon name="mic" color={composer.voiceSession.active ? colors.onAccent : colors.muted} size={19} />
                </Pressable>
                <SpringPressable
                  accessibilityRole="button" accessibilityLabel="Update draft"
                  disabled={!ready}
                  onPress={() => { hapticMedium(); composer.reviseDraft(); }}
                  style={[styles.submit, !ready && styles.disabled]}
                >
                  {ready && <DraftButtonFill triggerKey={`${turnCount}:${ready}`} />}
                  <Text style={styles.submitStar}>✳</Text>
                  <Text style={styles.action}>Update</Text>
                </SpringPressable>
              </View>
            </View>
          </DraftReveal>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1, minHeight: 0 },
  dock: {
    backgroundColor: colors.dock,
    borderRadius: radius.r16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 10,
    marginVertical: 8,
    gap: 6,
  },
  dockFocused: {
    borderColor: colors.accent,
  },
  input: { ...fontFace(), fontSize: 16, lineHeight: 23, color: colors.ink, paddingHorizontal: 4, paddingVertical: 0 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  mic: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  micActive: { backgroundColor: colors.accent },
  statusDock: { marginVertical: 8 },
  saved: { ...fontFace(), color: colors.success, fontSize: 13, textAlign: 'center', paddingBottom: 8 },
  submit: {
    marginLeft: 'auto',
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    minHeight: 42,
    paddingHorizontal: 18,
    overflow: 'hidden',
  },
  submitStar: { fontSize: 14, color: colors.onAccent, fontWeight: '700' },
  disabled: { opacity: 0.4 },
  action: { ...fontFace('extrabold'), color: colors.onAccent, fontSize: 14 },
});
