import { router, useLocalSearchParams } from 'expo-router';
import { useRef, useState, type ComponentRef } from 'react';
import { Keyboard, ScrollView } from 'react-native';
import { useAction, useAppRuntime } from '../../src/app/AppRuntimeContext';
import { BackHeader, Button, ErrorMessage, goBackOrReplace, Page } from '../../src/ui/components/primitives';
import { RecipeEditor, validRecipeDraft } from '../../src/ui/components/recipes/RecipeEditor';
import type { RecipeDraft } from '../../src/ui/components/recipes/RecipeEditor';
import { hapticSuccess } from '../../src/ui/haptics';

const EMPTY_DRAFT: RecipeDraft = { name: '', ingredients: [], cooked_weight_g: null, servings_count: null };

export default function NewMeal() {
  const params = useLocalSearchParams<{ meal?: string; date?: string }>();
  const { controller } = useAppRuntime();
  const action = useAction();
  const [draft, setDraft] = useState<RecipeDraft>(EMPTY_DRAFT);
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const scrollOffsetRef = useRef(0);
  const destinationParams = {
    ...(params.meal ? { meal: params.meal } : {}),
    ...(params.date ? { date: params.date } : {}),
  };

  const canSaveNew = validRecipeDraft(draft) && !action.busy;
  const saveNewMeal = () => {
    if (!canSaveNew) return;
    Keyboard.dismiss();
    void action.run(async () => {
      const meal = await controller.saveMealTemplate({ ...draft, name: draft.name.trim() });
      hapticSuccess();
      router.replace({ pathname: '/meals/[id]', params: { id: meal.id, ...destinationParams } });
    });
  };

  return (
    <Page scrollRef={scrollRef} onScroll={event => { scrollOffsetRef.current = event.nativeEvent.contentOffset.y; }}>
      <BackHeader
        title="New meal"
        backIcon="close"
        backLabel="Close new meal"
        onBack={() => { Keyboard.dismiss(); goBackOrReplace('/(tabs)/library'); }}
      />
      <RecipeEditor
        value={draft}
        onChange={setDraft}
        disabled={action.busy}
        scrollRef={scrollRef}
        scrollOffsetRef={scrollOffsetRef}
      />
      <ErrorMessage message={action.error} />
      <Button
        label={action.busy ? 'Saving…' : 'Save meal'}
        primary
        disabled={!canSaveNew}
        onPress={saveNewMeal}
      />
    </Page>
  );
}
