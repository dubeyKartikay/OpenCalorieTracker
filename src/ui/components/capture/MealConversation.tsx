import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { FadeInDown, useReducedMotion } from 'react-native-reanimated';
import type { DiaryEntrySnapshot } from '../../../domain';
import { colors, fontFace, radius } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { ErrorMessage } from '../primitives';
import { AICaptureLoadingCard, Turn } from './DraftActivity';
import { MealActiveDraftBlock, isDraftForMeal } from './MealDraftSection';
import type { MealInlineComposerController } from './MealInlineComposer';

export function MealConversation({ composer, meal, entries }: {
  composer: MealInlineComposerController;
  meal: string;
  entries: DiaryEntrySnapshot[];
}) {
  const { inputRef, date, unit, description, photo, ai, activeDraft, blocked, changeDescription, closeField } = composer;
  const draft = !photo && isDraftForMeal(activeDraft.draft, meal, date) ? activeDraft.draft : null;
  const capture = activeDraft.capturing?.meal === meal && activeDraft.capturing.date === date ? activeDraft.capturing : null;
  const error = activeDraft.actionError?.meal === meal && activeDraft.actionError.date === date ? activeDraft.actionError : null;
  const [height, setHeight] = useState(0);
  const [saved, setSaved] = useState<{ name: string; proposal: typeof draft } | null>(null);
  const reduced = useReducedMotion();
  const feed = useRef<ComponentRef<typeof ScrollView>>(null);
  const [available, setAvailable] = useState(0);
  const ready = error?.code !== 'plan_ineligible' && !blocked && !ai.loading && !!ai.value && (!!description.trim() || !!photo);
  const turnCount = draft?.turns.length ?? 0;
  useEffect(() => {
    if (!capture && !turnCount) return;
    const frame = requestAnimationFrame(() => feed.current?.scrollToEnd({ animated: !reduced }));
    return () => cancelAnimationFrame(frame);
  }, [capture, turnCount, reduced]);
  const maxHeight = Math.max(46, Math.min(184, available - 98));
  return (
    <View style={styles.body} onLayout={e => setAvailable(e.nativeEvent.layout.height)}>
      <ScrollView ref={feed} style={styles.body} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
        {draft?.turns.map((turn, index) => <Turn key={index} turn={turn} unit={unit} />)}
        {capture ? <AICaptureLoadingCard capture={capture} unit={unit} /> : draft ? (
          <Animated.View key={turnCount} {...(reduced ? {} : { entering: FadeInDown.duration(220) })}>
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
      {!capture && <ErrorMessage message={(!draft || error?.operation === 'capture' ? error?.message : null) ?? ai.error} />}
      {capture ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Cancel AI analysis" style={styles.cancel} onPress={activeDraft.cancelCapture}>
          <Text style={styles.label}>Cancel</Text>
        </Pressable>
      ) : (
        <View style={styles.dock}>
          <TextInput
            ref={inputRef}
            key={turnCount}
            multiline
            numberOfLines={draft ? 1 : 3}
            autoFocus={!!composer.fieldMeal && !draft && !blocked}
            accessibilityLabel={draft ? 'Revise draft' : 'Describe a meal'}
            placeholder={draft ? 'What would you change?' : 'Describe a meal'}
            placeholderTextColor={colors.muted}
            value={description}
            editable={!blocked}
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
            <Pressable
              accessibilityRole="button" accessibilityLabel={draft ? 'Update draft' : 'Draft'}
              disabled={!ready} onPress={() => composer.capture()}
              style={[styles.submit, !ready && styles.disabled]}>
              <DoopIcon name="sparkle" color={colors.onAccent} size={16} />
              <Text style={styles.action}>{draft ? 'Update' : 'Draft'}</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1, minHeight: 0 },
  dock: { backgroundColor: colors.dock, borderRadius: radius.r16, borderWidth: 1, borderColor: colors.border, padding: 10, marginVertical: 8, gap: 6 },
  input: { ...fontFace(), fontSize: 16, lineHeight: 23, color: colors.ink, paddingHorizontal: 4, paddingVertical: 0 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  mic: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center' },
  photo: { width: 40, height: 40, borderRadius: radius.r12 },
  cancel: { padding: 14, alignSelf: 'flex-end' },
  label: { ...fontFace('semibold'), color: colors.accent, fontSize: 14 },
  saved: { ...fontFace(), color: colors.success, fontSize: 13, textAlign: 'center', paddingBottom: 8 },
  submit: { marginLeft: 'auto', flexDirection: 'row', gap: 6, alignItems: 'center', backgroundColor: colors.accent, borderRadius: radius.full, minHeight: 44, paddingHorizontal: 18 },
  disabled: { opacity: 0.45 },
  action: { ...fontFace('bold'), color: colors.onAccent, fontSize: 14 },
});
