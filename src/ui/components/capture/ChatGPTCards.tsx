import { useId, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Svg, { Circle, Line, Text as SvgText } from 'react-native-svg';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, fontFamily, fontSize, radius, tabularNums } from '../../tokens';
import { DoopIcon, type DoopIconName } from '../DoopIcons';

export interface AIModelChoice {
  id: string;
  label: string;
  description?: string | undefined;
  supportsVision: boolean;
}

export interface ChatGPTConnectionCardProps {
  mode: 'disconnected' | 'chatgpt_oauth' | 'api_key';
  statusLabel: string;
  consentChecked: boolean;
  onToggleConsent: () => void;
  onConnectChatGPT: () => void;
  connectingOAuth: boolean;
  onSaveApiKey: (apiKey: string) => void;
  maskedKey?: string | null | undefined;
  models: AIModelChoice[];
  selectedModel: string;
  modelPinnedByUser?: boolean | undefined;
  onSelectModel: (modelId: string) => void;
  onResetModelToAuto?: (() => void) | undefined;
  modelsState?: 'idle' | 'loading' | 'loaded' | 'empty' | 'error' | undefined;
  modelsError?: string | null | undefined;
  onRetryModels?: (() => void) | undefined;
  onOpenManageUsage?: (() => void) | undefined;
  onDisconnect: () => void;
  oauthNote?: string | null | undefined;
  busy?: boolean | undefined;
}

const TRUST_ITEMS: readonly { icon: DoopIconName; label: string }[] = [
  { icon: 'lock', label: Platform.OS === 'web' ? 'Session memory only (Web)' : 'Encrypted on device' },
  { icon: 'sparkle', label: 'Uses your ChatGPT plan' },
  { icon: 'info', label: 'Meal input & matching foods sent · diary local' },
];

/** Live OpenAI Bridge SVG circuit: OCT ——— OPENAI. */
function OpenAIBridgeCircuit({
  mode,
  consentChecked,
  connectingOAuth,
}: {
  mode: ChatGPTConnectionCardProps['mode'];
  consentChecked: boolean;
  connectingOAuth: boolean;
}) {
  const connected = mode !== 'disconnected';
  const live = connected && consentChecked;
  const lineColor = live
    ? colors.success
    : connected
      ? colors.warning
      : connectingOAuth
        ? colors.accent
        : colors.border;
  const storageTag = Platform.OS === 'web' ? 'SESSION ONLY' : 'ENCRYPTED';
  const statusText = live
    ? mode === 'chatgpt_oauth'
      ? `CHATGPT PLAN · ${storageTag}`
      : `API KEY · ${storageTag}`
    : connected
      ? 'CONSENT OFF'
      : connectingOAuth
        ? 'WAITING FOR CHATGPT…'
        : 'DISCONNECTED';
  const statusColor = live
    ? colors.success
    : connected
      ? colors.warning
      : connectingOAuth
        ? colors.accent
        : colors.muted;

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={`OpenAI bridge ${statusText.toLowerCase()}`}
      style={styles.circuitWrap}
    >
      <Svg viewBox="0 0 320 74" width="100%" height={74} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
        {/* Left OCT node */}
        <Circle
          cx={32}
          cy={40}
          r={24}
          fill={colors.well}
          stroke={connected ? colors.accent : colors.border}
          strokeWidth={1.6}
        />
        <SvgText
          x={32}
          y={44}
          textAnchor="middle"
          fill={colors.ink}
          fontSize={10.5}
          fontWeight="800"
          fontFamily={fontFamily.extrabold}
        >
          OCT
        </SvgText>

        {/* Bridge line */}
        <Line
          x1={58}
          y1={40}
          x2={262}
          y2={40}
          stroke={lineColor}
          strokeWidth={2.2}
          {...(live ? {} : { strokeDasharray: '5 5' })}
        />

        {/* Status label above center */}
        <SvgText
          x={160}
          y={22}
          textAnchor="middle"
          fill={statusColor}
          fontSize={10.5}
          fontWeight="700"
          fontFamily={fontFamily.bold}
        >
          {statusText}
        </SvgText>

        {/* Center indicator: pulse dot when live/connecting, red break X when disconnected or consent off */}
        {live ? (
          <>
            <Circle cx={160} cy={40} r={9.5} fill="rgba(158,206,106,0.2)" />
            <Circle cx={160} cy={40} r={5} fill={colors.success} />
          </>
        ) : connectingOAuth ? (
          <>
            <Circle cx={160} cy={40} r={9.5} fill="rgba(122,162,247,0.22)" />
            <Circle cx={160} cy={40} r={5} fill={colors.accent} />
          </>
        ) : (
          <>
            <Line x1={153} y1={33} x2={167} y2={47} stroke={connected ? colors.warning : colors.danger} strokeWidth={2.2} strokeLinecap="round" />
            <Line x1={167} y1={33} x2={153} y2={47} stroke={connected ? colors.warning : colors.danger} strokeWidth={2.2} strokeLinecap="round" />
          </>
        )}

        {/* Right OPENAI node */}
        <Circle
          cx={288}
          cy={40}
          r={24}
          fill={live ? 'rgba(122,162,247,0.16)' : colors.well}
          stroke={live ? colors.success : connected ? colors.warning : colors.border}
          strokeWidth={1.6}
        />
        <SvgText
          x={288}
          y={44}
          textAnchor="middle"
          fill={connected ? colors.ink : colors.muted}
          fontSize={10}
          fontWeight="800"
          fontFamily={fontFamily.extrabold}
        >
          OPENAI
        </SvgText>
      </Svg>
    </View>
  );
}

export function resolveModelRadioKeyIndex(
  key: string | undefined,
  currentIdx: number,
  count: number,
): number | null {
  if (count <= 0 || !key) return null;
  if (key === 'ArrowDown' || key === 'ArrowRight') return (currentIdx + 1) % count;
  if (key === 'ArrowUp' || key === 'ArrowLeft') return (currentIdx - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === ' ' || key === 'Spacebar') return currentIdx;
  return null;
}

/** Cardless OpenAI / ChatGPT connection instrument shared by Settings AI dock tab and `/chatgpt`. */
export function ChatGPTConnectionCard(props: ChatGPTConnectionCardProps) {
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState('');
  const [signOutOpen, setSignOutOpen] = useState(false);
  const modelGroupId = useId();
  const modelRadioRefs = useRef<unknown[]>([]);

  const connected = props.mode !== 'disconnected';
  const selectedModelIdx = props.models.findIndex(item => item.id === props.selectedModel);
  const activeTabStopIdx = selectedModelIdx >= 0 ? selectedModelIdx : 0;

  const handleModelKeyDown = (event: { key?: string; preventDefault?: () => void }, currentIdx: number) => {
    if (Platform.OS !== 'web' || props.busy || props.models.length === 0) return;
    const nextIdx = resolveModelRadioKeyIndex(event.key, currentIdx, props.models.length);
    if (nextIdx === null) return;
    event.preventDefault?.();
    const target = props.models[nextIdx];
    if (!target) return;
    const isSpace = event.key === ' ' || event.key === 'Spacebar';
    if (isSpace || target.id !== props.selectedModel) {
      if (target.id !== props.selectedModel) hapticSelection();
      props.onSelectModel(target.id);
    }
    const node = modelRadioRefs.current[nextIdx] as { focus?: () => void } | null | undefined;
    node?.focus?.();
  };

  return (
    <View style={styles.content}>
      {/* Live Bridge Circuit */}
      {connected && props.maskedKey ? (
        <View style={styles.bridgeHeader}>
          <Text style={styles.maskedKey}>{props.maskedKey}</Text>
        </View>
      ) : null}

      <OpenAIBridgeCircuit
        mode={props.mode}
        consentChecked={props.consentChecked}
        connectingOAuth={props.connectingOAuth}
      />

      {connected ? (
        <>
          <View style={styles.modelHeaderRow}>
            <Text style={styles.dimLabel}>ACTIVE MODEL</Text>
            <View style={styles.modelHeaderActions}>
              {props.modelPinnedByUser && props.onResetModelToAuto ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Use automatic model selection"
                  disabled={props.busy}
                  hitSlop={6}
                  onPress={() => {
                    hapticSelection();
                    props.onResetModelToAuto?.();
                  }}
                  style={({ pressed }) => [pressed && styles.pressed]}
                >
                  <Text style={styles.autoLink}>Auto</Text>
                </Pressable>
              ) : null}
              {props.onRetryModels && props.consentChecked && props.modelsState !== 'loading' ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Refresh models"
                  disabled={props.busy}
                  hitSlop={6}
                  onPress={() => {
                    hapticSelection();
                    props.onRetryModels?.();
                  }}
                  style={({ pressed }) => [pressed && styles.pressed]}
                >
                  <Text style={styles.refreshLink}>Refresh</Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          <View accessibilityRole="radiogroup" accessibilityLabel="Active OpenAI model">
            {!props.consentChecked && props.models.length === 0 ? (
              <View style={styles.modelStatusRow}>
                <Text style={styles.microText}>Allow meal analysis to load models from OpenAI.</Text>
              </View>
            ) : props.modelsState === 'loading' ? (
              <View style={styles.modelStatusRow}>
                <Text style={styles.microText}>Loading models from OpenAI…</Text>
              </View>
            ) : props.modelsState === 'error' ? (
              <View style={styles.modelStatusRow}>
                <Text style={styles.microText}>
                  {props.modelsError ?? 'Could not load models from OpenAI.'}
                </Text>
                {props.onRetryModels && props.consentChecked ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={props.busy}
                    onPress={props.onRetryModels}
                    style={styles.barePill}
                  >
                    <Text style={styles.pillLabel}>Retry</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : props.modelsState === 'empty' || props.models.length === 0 ? (
              <View style={styles.modelStatusRow}>
                <Text style={styles.microText}>
                  {props.modelsError ?? 'No compatible models available for this account.'}
                </Text>
                {props.onRetryModels && props.consentChecked ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={props.busy}
                    onPress={props.onRetryModels}
                    style={styles.barePill}
                  >
                    <Text style={styles.pillLabel}>Retry</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <View style={styles.modelList}>
                {props.models.map((item, idx) => {
                  const selected = item.id === props.selectedModel;
                  const descId = item.description ? `${modelGroupId}-desc-${idx}` : undefined;
                  const webRadioProps = Platform.OS === 'web'
                    ? {
                        'aria-checked': selected,
                        ...(descId ? { 'aria-describedby': descId } : {}),
                        tabIndex: idx === activeTabStopIdx ? 0 : -1,
                        onKeyDown: (event: { key?: string; preventDefault?: () => void }) =>
                          handleModelKeyDown(event, idx),
                      }
                    : {
                        ...(item.description ? { accessibilityHint: item.description } : {}),
                      };
                  return (
                    <Pressable
                      key={item.id}
                      ref={node => {
                        modelRadioRefs.current[idx] = node;
                      }}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: props.busy }}
                      accessibilityLabel={item.label}
                      disabled={props.busy}
                      onPress={() => {
                        if (!selected) hapticSelection();
                        props.onSelectModel(item.id);
                      }}
                      {...(webRadioProps as Record<string, unknown>)}
                      style={({ pressed }) => [
                        styles.modelCard,
                        selected && styles.modelCardSelected,
                        pressed && styles.pressed,
                      ]}
                    >
                      <View style={styles.modelCardHead}>
                        <Text
                          style={[styles.modelLabel, selected && styles.modelLabelSelected]}
                        >
                          {item.label}
                        </Text>
                        <View style={[styles.modelRadio, selected && styles.modelRadioSelected]}>
                          {selected ? (
                            <DoopIcon name="check" size={14} color={colors.onAccent} />
                          ) : null}
                        </View>
                      </View>
                      {item.description ? (
                        <Text nativeID={descId} style={styles.modelDescription}>{item.description}</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>

          {/* Bottom Connection Actions */}
          <View style={styles.actionsBar}>
            <View style={styles.actionsLeft}>
              {props.onOpenManageUsage ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={props.busy}
                  onPress={props.onOpenManageUsage}
                  style={({ pressed }) => [styles.barePill, pressed && styles.pressed]}
                >
                  <Text style={styles.pillLabel}>Manage usage</Text>
                  <DoopIcon name="external" size={12} color={colors.muted} />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: props.busy || props.connectingOAuth }}
                disabled={props.busy || props.connectingOAuth}
                onPress={() =>
                  props.mode === 'chatgpt_oauth'
                    ? props.onConnectChatGPT()
                    : setKeyOpen(open => !open)
                }
                style={({ pressed }) => [
                  styles.barePill,
                  (props.busy || props.connectingOAuth) && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.pillLabel}>Reconnect</Text>
              </Pressable>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: signOutOpen, disabled: props.busy }}
              disabled={props.busy}
              onPress={() => {
                hapticSelection();
                setSignOutOpen(open => !open);
              }}
              style={({ pressed }) => [styles.barePill, styles.dangerPill, pressed && styles.pressed]}
            >
              <Text style={styles.dangerLabel}>Sign out</Text>
            </Pressable>
          </View>

          {signOutOpen ? (
            <View style={styles.confirmRow}>
              <Text style={styles.confirmText}>Sign out on this device?</Text>
              <View style={styles.confirmBtns}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setSignOutOpen(false)}
                  style={({ pressed }) => [styles.barePill, pressed && styles.pressed]}
                >
                  <Text style={styles.pillLabel}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Confirm sign out"
                  disabled={props.busy}
                  onPress={() => {
                    setSignOutOpen(false);
                    props.onDisconnect();
                  }}
                  style={({ pressed }) => [styles.barePill, styles.dangerPill, pressed && styles.pressed]}
                >
                  <Text style={styles.dangerLabel}>Sign out</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </>
      ) : (
        <>
          {/* Cardless 3 Single-Line Trust Rows */}
          <View style={styles.trustList}>
            {TRUST_ITEMS.map((item, index) => (
              <View
                key={item.label}
                style={[styles.trustRow, index === TRUST_ITEMS.length - 1 && styles.trustRowLast]}
              >
                <View style={styles.trustIcon}>
                  <DoopIcon name={item.icon} size={16} color={colors.accent} />
                </View>
                <Text style={styles.trustTitle}>{item.label}</Text>
              </View>
            ))}
          </View>

          {/* Consent Toggle */}
          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="Allow OpenAI meal analysis"
            accessibilityState={{ checked: props.consentChecked, disabled: props.busy }}
            disabled={props.busy}
            onPress={() => {
              hapticSelection();
              props.onToggleConsent();
            }}
            style={styles.consent}
          >
            <View style={[styles.checkbox, props.consentChecked && styles.checkboxOn]}>
              {props.consentChecked ? <DoopIcon name="check" size={14} color={colors.onAccent} /> : null}
            </View>
            <Text style={styles.consentLabel}>Allow meal analysis</Text>
          </Pressable>

          {/* Primary OAuth Button */}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !props.consentChecked || props.busy || props.connectingOAuth }}
            disabled={!props.consentChecked || props.busy || props.connectingOAuth}
            onPress={props.onConnectChatGPT}
            style={({ pressed }) => [
              styles.primary,
              (!props.consentChecked || props.connectingOAuth) && styles.primaryDisabled,
              pressed && styles.pressed,
            ]}
          >
            <Text
              style={[
                styles.primaryLabel,
                (!props.consentChecked || props.connectingOAuth) && styles.primaryLabelDisabled,
              ]}
            >
              {props.connectingOAuth ? 'Waiting for ChatGPT…' : 'Continue with ChatGPT'}
            </Text>
          </Pressable>

          {/* Secondary API Key Toggle */}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: keyOpen, disabled: props.busy }}
            disabled={props.busy}
            onPress={() => {
              hapticSelection();
              setKeyOpen(open => !open);
            }}
            style={({ pressed }) => [styles.apiKeyToggle, pressed && styles.pressed]}
          >
            <DoopIcon name="key" size={15} color={colors.muted} />
            <Text style={styles.pillLabel}>API key</Text>
          </Pressable>
        </>
      )}

      {/* Inline Hairline API Key Entry */}
      {keyOpen ? (
        <View style={styles.keyBlock}>
          <View style={styles.keyField}>
            <DoopIcon name="key" size={15} color={colors.muted} />
            <TextInput
              accessibilityLabel="OpenAI API key"
              value={key}
              onChangeText={setKey}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              placeholder="sk-proj-…"
              placeholderTextColor={colors.muted}
              style={styles.keyInput}
              editable={!props.busy}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Save API key"
              disabled={props.busy || !key.trim()}
              onPress={() => {
                if (key.trim()) {
                  props.onSaveApiKey(key.trim());
                  setKey('');
                }
              }}
              style={[styles.saveKeyPill, key.trim() ? styles.checkboxOn : null]}
            >
              <Text style={[styles.pillLabel, key.trim() ? { color: colors.onAccent } : null]}>Save</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {props.oauthNote ? (
        <View style={styles.noteLine}>
          <Text accessibilityLiveRegion="polite" style={styles.noteText}>
            {props.oauthNote}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: 2,
  },
  bridgeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 4,
  },
  dimLabel: {
    ...fontFace('extrabold'),
    fontSize: 11.5,
    letterSpacing: 0.85,
    textTransform: 'uppercase',
    color: colors.muted,
    opacity: 0.78,
  },
  maskedKey: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: 12.5,
    color: colors.muted,
    opacity: 0.82,
  },
  circuitWrap: {
    width: '100%',
    marginBottom: 8,
  },
  modelHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 6,
    marginBottom: 4,
  },
  modelHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  autoLink: {
    ...fontFace('semibold'),
    fontSize: fontSize.t11,
    color: colors.muted,
  },
  refreshLink: {
    ...fontFace('semibold'),
    fontSize: fontSize.t11,
    color: colors.accent,
  },
  modelStatusRow: {
    paddingVertical: 12,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  modelList: {
    gap: 10,
    marginTop: 6,
  },
  modelCard: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: radius.r16,
    borderWidth: 1.5,
    borderColor: colors.hairline,
    backgroundColor: colors.dock,
    gap: 6,
  },
  modelCardSelected: {
    backgroundColor: colors.surface,
    borderColor: colors.accent,
  },
  modelCardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  modelLabel: {
    ...fontFace('bold'),
    fontSize: 16,
    letterSpacing: -0.25,
    color: colors.ink,
    flex: 1,
    minWidth: 0,
  },
  modelLabelSelected: {
    ...fontFace('extrabold'),
    color: colors.accent,
  },
  modelDescription: {
    ...fontFace('medium'),
    fontSize: 13.5,
    lineHeight: 19,
    color: colors.muted,
  },
  modelRadio: {
    width: 22,
    height: 22,
    flexShrink: 0,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modelRadioSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  actionsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
  actionsLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  barePill: {
    minHeight: 42,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  dangerPill: {
    borderColor: 'rgba(247,118,142,0.45)',
  },
  pillLabel: {
    ...fontFace('semibold'),
    fontSize: 13.5,
    color: colors.muted,
  },
  dangerLabel: {
    ...fontFace('semibold'),
    fontSize: 13.5,
    color: colors.danger,
  },
  confirmRow: {
    marginTop: 12,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 10,
  },
  confirmText: {
    ...fontFace('semibold'),
    fontSize: fontSize.t13,
    color: colors.ink,
  },
  confirmBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  trustList: {
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
    marginTop: 4,
  },
  trustRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
  },
  trustRowLast: {
    borderBottomWidth: 0,
  },
  trustIcon: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  trustTitle: {
    ...fontFace('semibold'),
    fontSize: 14.5,
    color: colors.ink,
    flex: 1,
  },
  consent: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 12,
  },
  checkbox: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxOn: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  consentLabel: {
    ...fontFace('semibold'),
    fontSize: 14.5,
    color: colors.ink,
    flex: 1,
  },
  primary: {
    height: 50,
    borderRadius: radius.r12,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 10,
  },
  primaryDisabled: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  primaryLabel: {
    ...fontFace('extrabold'),
    fontSize: 15,
    color: colors.onAccent,
  },
  primaryLabelDisabled: {
    color: colors.muted,
    opacity: 0.65,
  },
  apiKeyToggle: {
    minHeight: 46,
    marginTop: 10,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  keyBlock: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderColor: colors.hairline,
    gap: 6,
  },
  keyField: {
    minHeight: 44,
    paddingBottom: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  keyInput: {
    ...fontFace('medium'),
    ...tabularNums,
    flex: 1,
    minWidth: 0,
    color: colors.ink,
    fontSize: fontSize.t13,
    height: 40,
  },
  saveKeyPill: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noteLine: {
    marginTop: 12,
    paddingLeft: 10,
    paddingVertical: 4,
    borderLeftWidth: 2,
    borderLeftColor: colors.accent,
  },
  noteText: {
    ...fontFace('medium'),
    fontSize: fontSize.t12,
    color: colors.ink,
    lineHeight: 17,
  },
  microText: {
    ...fontFace('medium'),
    fontSize: 12.5,
    color: colors.muted,
    opacity: 0.8,
    lineHeight: 18,
    flexShrink: 1,
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.7,
  },
});
