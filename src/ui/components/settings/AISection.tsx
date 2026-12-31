import { StyleSheet, View } from 'react-native';
import { ChatGPTConnectionCard } from '../capture';
import { ErrorMessage, Muted } from '../primitives';
import { BarePill, ConsolePrimaryButton } from './shared';
import { useChatGPTController } from './useChatGPTController';

/** AI (ChatGPT) instrument shared between Settings' AI dock tab and `/chatgpt`. */
export function AISection({ active = true }: { active?: boolean | undefined }) {
  const ai = useChatGPTController({ active });
  const value = ai.status.value;

  return (
    <View style={styles.root}>
      <ErrorMessage message={ai.action.error ?? ai.status.error} />
      {ai.status.loading && !value ? <Muted>Checking AI connection…</Muted> : null}
      {value ? (
        <ChatGPTConnectionCard
          mode={value.mode}
          statusLabel={value.statusLabel}
          consentChecked={value.consentAccepted}
          busy={ai.action.busy || ai.status.loading}
          connectingOAuth={ai.connectingOAuth}
          onToggleConsent={ai.toggleConsent}
          onConnectChatGPT={ai.connectChatGPT}
          onSaveApiKey={ai.saveApiKey}
          maskedKey={value.maskedKey}
          models={value.models}
          selectedModel={value.model}
          modelPinnedByUser={value.modelPinnedByUser}
          modelsState={value.modelsState}
          modelsError={value.modelsError}
          onRetryModels={ai.retryModels}
          onSelectModel={ai.selectModel}
          onResetModelToAuto={ai.resetModelToAuto}
          {...(value.mode === 'chatgpt_oauth' ? { onOpenManageUsage: ai.openManageUsage } : {})}
          onDisconnect={ai.disconnect}
          oauthNote={ai.oauthNote}
        />
      ) : null}

      {ai.connectingOAuth ? (
        <View style={styles.extraAction}>
          <BarePill label="Cancel sign-in" onPress={ai.cancelOAuth} />
        </View>
      ) : null}

      {value && value.mode !== 'disconnected' && !value.consentAccepted ? (
        <View style={styles.extraAction}>
          <ConsolePrimaryButton
            label="Allow OpenAI to analyze meals and matching foods"
            disabled={ai.action.busy}
            onPress={ai.acceptConsent}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 10,
  },
  extraAction: {
    marginTop: 4,
  },
});
