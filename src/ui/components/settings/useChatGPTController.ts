import { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import { useAction, useAIStatus, useAppRuntime } from '../../../app/AppRuntimeContext';

/**
 * Shared ChatGPT OAuth, API key, model refresh, and Android AppState grace-timer hook.
 * Used identically by Settings' AI dock tab and the standalone `/chatgpt` route.
 */
export function useChatGPTController(options?: { active?: boolean | undefined }) {
  const active = options?.active ?? true;
  const { controller } = useAppRuntime();
  const status = useAIStatus();
  const action = useAction();
  const [oauthNote, setOAuthNote] = useState<string | null>(null);
  const [localConnectingOAuth, setLocalConnectingOAuth] = useState(false);
  const leftAppDuringOAuthRef = useRef(false);

  const connectingOAuth = localConnectingOAuth || Boolean(status.value?.oauthPending);
  const oauthAttemptId = status.value?.oauthAttemptId ?? null;

  useEffect(() => {
    if (!localConnectingOAuth || oauthAttemptId == null || Platform.OS !== 'android') {
      leftAppDuringOAuthRef.current = false;
      return;
    }
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const ownedAttemptId = oauthAttemptId;
    const sub = AppState.addEventListener('change', state => {
      if (state === 'background' || state === 'inactive') {
        leftAppDuringOAuthRef.current = true;
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
      } else if (state === 'active' && leftAppDuringOAuthRef.current) {
        // Give the loopback redirect a short grace window after returning from Custom Tabs,
        // then cancel only the owned attempt if the user backed out without completing sign-in.
        if (graceTimer !== null) clearTimeout(graceTimer);
        graceTimer = setTimeout(() => {
          graceTimer = null;
          controller.cancelPendingOAuthCallback(ownedAttemptId);
        }, 2500);
      }
    });
    return () => {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
        // Cancel only the owned attempt so a second surface's newer attempt is never cancelled.
        controller.cancelPendingOAuthCallback(ownedAttemptId);
      }
      sub.remove();
    };
  }, [localConnectingOAuth, oauthAttemptId, controller]);

  const connectedMode = status.value?.mode;
  const consentAccepted = status.value?.consentAccepted ?? false;
  const credentialGeneration = status.value?.credentialGeneration;
  useEffect(() => {
    if (active && connectedMode && connectedMode !== 'disconnected' && consentAccepted) {
      void controller.refreshAvailableAIModels();
    }
  }, [active, connectedMode, consentAccepted, credentialGeneration, controller]);

  const toggleConsent = () => {
    if (!status.value) return;
    void action.run(() => controller.setAIConsent(!status.value!.consentAccepted));
  };

  const acceptConsent = () => {
    void action.run(() => controller.setAIConsent(true));
  };

  const connectChatGPT = () => {
    void action.run(async () => {
      setLocalConnectingOAuth(true);
      try {
        const result = await controller.connectChatGPTOAuth();
        setOAuthNote(result.message);
      } finally {
        setLocalConnectingOAuth(false);
      }
    });
  };

  const cancelOAuth = () => {
    controller.cancelChatGPTOAuth();
  };

  const saveApiKey = (key: string) => {
    void action.run(async () => {
      if (!status.value?.consentAccepted) {
        throw new Error('Allow AI meal analysis before saving a key.');
      }
      await controller.saveApiKey(key);
      setOAuthNote(null);
    });
  };

  const retryModels = () => {
    if (!status.value?.consentAccepted) return;
    void controller.refreshAvailableAIModels({ force: true });
  };

  const selectModel = (model: string) => {
    void action.run(() => controller.setAIModel(model));
  };

  const resetModelToAuto = () => {
    void action.run(() => controller.resetAIModelToAuto());
  };

  const openManageUsage = () => {
    void action.run(() => Linking.openURL('https://chatgpt.com/#settings'));
  };

  const disconnect = () => {
    void action.run(async () => {
      const result = await controller.disconnectAI();
      setOAuthNote(
        result.revokedRemote
          ? null
          : 'Signed out on this device. Remote revocation could not be confirmed; you can also revoke access in ChatGPT settings.',
      );
    });
  };

  return {
    status,
    action,
    oauthNote,
    connectingOAuth,
    toggleConsent,
    acceptConsent,
    connectChatGPT,
    cancelOAuth,
    saveApiKey,
    retryModels,
    selectModel,
    resetModelToAuto,
    openManageUsage,
    disconnect,
  };
}
