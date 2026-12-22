import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, {
  Easing,
  Extrapolation,
  FadeInDown,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  type SharedValue,
} from 'react-native-reanimated';
import type { DiaryEntrySnapshot } from '../../../domain';
import { hapticMedium, hapticWarning } from '../../haptics';
import { colors, fontFace, radius } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { ErrorMessage } from '../primitives';
import { AICaptureLoadingCard, Turn } from './DraftActivity';
import { DraftButtonFill, SpringPressable, useMicroShake } from './DraftMotion';
import { MealActiveDraftBlock, isDraftForMeal } from './MealDraftSection';
import type { MealInlineComposerController } from './MealInlineComposer';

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
  const { inputRef, date, unit, description, photo, ai, activeDraft, blocked, changeDescription, closeField } = composer;
  const draft = !photo && isDraftForMeal(activeDraft.draft, meal, date) ? activeDraft.draft : null;
  const capture = activeDraft.capturing?.meal === meal && activeDraft.capturing.date === date ? activeDraft.capturing : null;
  const error = activeDraft.actionError?.meal === meal && activeDraft.actionError.date === date ? activeDraft.actionError : null;
  const [height, setHeight] = useState(0);
  const [focused, setFocused] = useState(false);
  const [saved, setSaved] = useState<{ name: string; proposal: typeof draft } | null>(null);
  const reduced = useReducedMotion();
  const feed = useRef<ComponentRef<typeof ScrollView>>(null);
  const localInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const [available, setAvailable] = useState(0);
  const ready = error?.code !== 'plan_ineligible' && !blocked && !ai.loading && !!ai.value && (!!description.trim() || !!photo);
  const turnCount = draft?.turns.length ?? 0;
  const visibleError = !capture ? ((!draft || error?.operation === 'capture' ? error?.message : null) ?? ai.error) : null;
  const { animatedStyle: draftThumpStyle, triggerThump } = useMicroShake();
  const { animatedStyle: dockShakeStyle, triggerShake } = useMicroShake();
  const prevTurnCountRef = useRef(turnCount);
  const prevErrorRef = useRef<string | null>(visibleError);

  useEffect(() => {
    if (turnCount > prevTurnCountRef.current && draft && !capture) {
      triggerThump(1);
    }
    prevTurnCountRef.current = turnCount;
  }, [capture, draft, triggerThump, turnCount]);

  useEffect(() => {
    if (visibleError && visibleError !== prevErrorRef.current) {
      hapticWarning();
      triggerShake();
    }
    prevErrorRef.current = visibleError;
  }, [triggerShake, visibleError]);

  useEffect(() => {
    if (!active || !composer.fieldMeal || draft || blocked || capture) return;
    const timer = setTimeout(() => {
      localInputRef.current?.focus();
    }, reduced ? 0 : 120);
    return () => clearTimeout(timer);
  }, [active, blocked, capture, composer.fieldMeal, draft, reduced]);

  useEffect(() => {
    if (!capture && !turnCount) return;
    const frame = requestAnimationFrame(() => feed.current?.scrollToEnd({ animated: !reduced }));
    return () => cancelAnimationFrame(frame);
  }, [capture, turnCount, reduced]);

  const feedTransitionStyle = useAnimatedStyle(() => {
    if (!modeProgress) return {};
    const p = modeProgress.value;
    return {
      opacity: interpolate(p, [0.22, 0.92], [0, 1], Extrapolation.CLAMP),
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
        <ScrollView ref={feed} style={styles.body} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
          {draft?.turns.map((turn, index) => <Turn key={index} turn={turn} unit={unit} />)}
          {capture ? <AICaptureLoadingCard capture={capture} unit={unit} /> : draft ? (
            <Animated.View
              key={turnCount}
              style={draftThumpStyle}
              {...(reduced ? {} : { entering: FadeInDown.duration(280).easing(Easing.bezier(0.22, 1.3, 0.4, 1)) })}
            >
              <MealActiveDraftBlock embedded meal={meal} date={date} energyUnit={unit}
                entries={entries.filter(entry => entry.meal === meal)} blocked={blocked}
                onClosed={closeField} onSavedAsMeal={name => {
                  setSaved({ name, proposal: draft });
                  requestAnimationFrame(() => feed.current?.scrollToEnd({ animated: !reduced }));
                }} />
              {saved?.proposal === draft && <Text style={styles.saved}>Saved · {saved.name}</Text>}
            </Animated.View>
          ) : null}
        </ScrollView>
      </Animated.View>
      <Animated.View style={dockShakeStyle}>
        <ErrorMessage message={visibleError} />
      </Animated.View>
      <Animated.View style={dockTransitionStyle}>
        {capture ? (
          <View style={styles.stopBar}>
            <SpringPressable
              accessibilityRole="button"
              accessibilityLabel="Cancel AI analysis"
              style={styles.stopBtn}
              onPress={activeDraft.cancelCapture}
            >
              <Text style={styles.stopLabel}>■ Stop</Text>
            </SpringPressable>
          </View>
        ) : (
          <View style={[styles.dock, focused && styles.dockFocused]}>
            <TextInput
              ref={node => {
                localInputRef.current = node;
                if (active) inputRef.current = node;
              }}
              key={turnCount}
              multiline
              numberOfLines={draft ? 1 : 3}
              accessibilityLabel={draft ? 'Revise draft' : 'Describe a meal'}
              placeholder={draft ? 'What would you change?' : 'Describe a meal'}
              placeholderTextColor={colors.muted}
              value={description}
              editable={!blocked && active}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChangeText={text => { changeDescription(text); if (error) activeDraft.clearError(); }}
              onContentSizeChange={e => setHeight(e.nativeEvent.contentSize.height)}
              submitBehavior="newline"
              textAlignVertical="top"
              style={[styles.input, { height: Math.min(maxHeight, Math.max(draft ? 28 : 72, description ? height : 0)) }]}
            />
            <View style={styles.row}>
              {photo ? (
                <Pressable accessibilityRole="button" accessibilityLabel="Remove photo" onPress={() => composer.setPhoto(null)}>
                  <Image source={{ uri: photo.uri }} style={styles.photo} />
                </Pressable>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel="Dictate meal" disabled={blocked} style={styles.mic}
                onPress={() => composer.voice(meal)}>
                <DoopIcon name="mic" color={colors.muted} size={19} />
              </Pressable>
              <SpringPressable
                accessibilityRole="button" accessibilityLabel={draft ? 'Update draft' : 'Draft'}
                disabled={!ready}
                onPress={() => { hapticMedium(); composer.capture(); }}
                style={[styles.submit, !ready && styles.disabled]}
              >
                {ready && <DraftButtonFill triggerKey={`${turnCount}:${ready}`} />}
                <Text style={styles.submitStar}>✳</Text>
                <Text style={styles.action}>{draft ? 'Update' : 'Draft'}</Text>
              </SpringPressable>
            </View>
          </View>
        )}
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
  mic: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center' },
  photo: { width: 40, height: 40, borderRadius: radius.r12 },
  stopBar: { flexDirection: 'row', justifyContent: 'flex-end', paddingVertical: 10 },
  stopBtn: {
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: radius.full,
    backgroundColor: colors.danger + '1c',
    borderWidth: 1,
    borderColor: colors.danger + '77',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopLabel: { ...fontFace('bold'), color: colors.danger, fontSize: 13 },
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
