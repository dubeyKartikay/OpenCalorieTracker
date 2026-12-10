import { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Svg, { Circle, Line, Text as SvgText } from 'react-native-svg';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, fontFamily, fontSize, radius, tabularNums } from '../../tokens';
import { DoopIcon, type DoopIconName } from '../DoopIcons';

export interface AIModelChoice {
  id: string;
  label: string;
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
  onSelectModel: (modelId: string) => void;
  modelsState?: 'idle' | 'loading' | 'loaded' | 'empty' | 'error' | undefined;
  modelsError?: string | null | undefined;
  onRetryModels?: (() => void) | undefined;
  onOpenManageUsage?: (() => void) | undefined;
  onDisconnect: () => void;
  oauthNote?: string | null | undefined;
  busy?: boolean | undefined;
}

const FOOTER = 'Disconnecting deletes nothing · manual logging always works';

const TRUST_ITEMS: readonly { icon: DoopIconName; title: string; detail: string }[] = [
  { icon: 'lock', title: 'Direct to OpenAI', detail: 'Tokens stay in encrypted device storage' },
  { icon: 'sparkle', title: 'Uses your ChatGPT plan', detail: 'Plus, Pro, or Business · set limits on OpenAI' },
  { icon: 'info', title: 'Meal analysis data', detail: 'Meal input & matching foods only · diary stays local' },
];

/** Live OpenAI Bridge SVG circuit: DOOP ——— OPENAI. */
function OpenAIBridgeCircuit({
  mode,
  connectingOAuth,
}: {
  mode: ChatGPTConnectionCardProps['mode'];
  connectingOAuth: boolean;
}) {
  const connected = mode !== 'disconnected';
  const lineColor = connected ? colors.success : connectingOAuth ? colors.accent : colors.border;
  const statusText = connected
    ? mode === 'chatgpt_oauth'
      ? 'CHATGPT PLAN · ENCRYPTED'
      : 'API KEY · ENCRYPTED'
    : connectingOAuth
      ? 'WAITING FOR CHATGPT…'
      : 'DISCONNECTED';
  const statusColor = connected ? colors.success : connectingOAuth ? colors.accent : colors.muted;

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={`OpenAI bridge ${statusText.toLowerCase()}`}
      style={styles.circuitWrap}
    >
      <Svg viewBox="0 0 320 64" width="100%" height={64} {...(Platform.OS === 'web' ? {} : { accessible: false })}>
        {/* Left DOOP node */}
        <Circle
          cx={30}
          cy={34}
          r={21}
          fill={colors.well}
          stroke={connected ? colors.accent : colors.border}
          strokeWidth={1.5}
        />
        <SvgText
          x={30}
          y={37}
          textAnchor="middle"
          fill={colors.ink}
          fontSize={9.5}
          fontWeight="800"
          fontFamily={fontFamily.extrabold}
        >
          DOOP
        </SvgText>

        {/* Bridge line */}
        <Line
          x1={53}
          y1={34}
          x2={267}
          y2={34}
          stroke={lineColor}
          strokeWidth={2}
          {...(connected ? {} : { strokeDasharray: '5 5' })}
        />

        {/* Status label above center */}
        <SvgText
          x={160}
          y={19}
          textAnchor="middle"
          fill={statusColor}
          fontSize={9}
          fontWeight="700"
          fontFamily={fontFamily.bold}
        >
          {statusText}
        </SvgText>

        {/* Center indicator: pulse dot when live/connecting, red break X when disconnected */}
        {connected ? (
          <>
            <Circle cx={160} cy={34} r={8.5} fill="rgba(158,206,106,0.2)" />
            <Circle cx={160} cy={34} r={4.5} fill={colors.success} />
          </>
        ) : connectingOAuth ? (
          <>
            <Circle cx={160} cy={34} r={8.5} fill="rgba(122,162,247,0.22)" />
            <Circle cx={160} cy={34} r={4.5} fill={colors.accent} />
          </>
        ) : (
          <>
            <Line x1={154} y1={28} x2={166} y2={40} stroke={colors.danger} strokeWidth={2} strokeLinecap="round" />
            <Line x1={166} y1={28} x2={154} y2={40} stroke={colors.danger} strokeWidth={2} strokeLinecap="round" />
          </>
        )}

        {/* Right OPENAI node */}
        <Circle
          cx={290}
          cy={34}
          r={21}
          fill={connected ? 'rgba(122,162,247,0.16)' : colors.well}
          stroke={connected ? colors.success : colors.border}
          strokeWidth={1.5}
        />
        <SvgText
          x={290}
          y={37}
          textAnchor="middle"
          fill={connected ? colors.ink : colors.muted}
          fontSize={9}
          fontWeight="800"
          fontFamily={fontFamily.extrabold}
        >
          OPENAI
        </SvgText>
      </Svg>
    </View>
  );
}

/** Cardless OpenAI / ChatGPT connection instrument shared by Settings AI dock tab and `/chatgpt`. */
export function ChatGPTConnectionCard(props: ChatGPTConnectionCardProps) {
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState('');
  const [signOutOpen, setSignOutOpen] = useState(false);

  const connected = props.mode !== 'disconnected';

  return (
    <View style={styles.content}>
      {/* Live Bridge Header + Circuit */}
      <View style={styles.bridgeHeader}>
        <Text style={styles.dimLabel}>OPENAI BRIDGE</Text>
        {connected && props.maskedKey ? (
          <Text style={styles.maskedKey}>{props.maskedKey}</Text>
        ) : null}
      </View>

      <OpenAIBridgeCircuit mode={props.mode} connectingOAuth={props.connectingOAuth} />

      {connected ? (
        <>
          <View style={styles.modelHeaderRow}>
            <Text style={styles.dimLabel}>ACTIVE MODEL</Text>
            {props.onRetryModels && props.modelsState !== 'loading' ? (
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

          <View accessibilityRole="radiogroup" accessibilityLabel="Active OpenAI model">
            {props.modelsState === 'loading' ? (
              <View style={styles.modelStatusRow}>
                <Text style={styles.microText}>Loading models from OpenAI…</Text>
              </View>
            ) : props.modelsState === 'error' ? (
              <View style={styles.modelStatusRow}>
                <Text style={styles.microText}>
                  {props.modelsError ?? 'Could not load models from OpenAI.'}
                </Text>
                {props.onRetryModels ? (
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
                {props.onRetryModels ? (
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
              props.models.map((item, idx) => {
                const selected = item.id === props.selectedModel;
                const isLast = idx === props.models.length - 1;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected, disabled: props.busy }}
                    disabled={props.busy}
                    onPress={() => {
                      if (!selected) hapticSelection();
                      props.onSelectModel(item.id);
                    }}
                    style={({ pressed }) => [
                      styles.modelRow,
                      isLast && styles.modelRowLast,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.modelLabel, selected && styles.modelLabelSelected]}
                    >
                      {item.label}
                    </Text>
                    <View style={styles.modelTrailing}>
                      {item.supportsVision ? (
                        <DoopIcon name="camera" size={14} color={colors.muted} />
                      ) : null}
                      {selected ? (
                        <DoopIcon name="check" size={15} color={colors.accent} />
                      ) : (
                        <View style={{ width: 15 }} />
                      )}
                    </View>
                  </Pressable>
                );
              })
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
                disabled={props.busy}
                onPress={() =>
                  props.mode === 'chatgpt_oauth'
                    ? props.onConnectChatGPT()
                    : setKeyOpen(open => !open)
                }
                style={({ pressed }) => [styles.barePill, pressed && styles.pressed]}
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
          {/* Cardless 3 Hairline Trust Rows */}
          <View style={styles.trustList}>
            {TRUST_ITEMS.map((item, index) => (
              <View
                key={item.title}
                style={[styles.trustRow, index === TRUST_ITEMS.length - 1 && styles.trustRowLast]}
              >
                <View style={styles.trustIcon}>
                  <DoopIcon name={item.icon} size={15} color={colors.accent} />
                </View>
                <View style={styles.trustCopy}>
                  <Text style={styles.trustTitle}>{item.title}</Text>
                  <Text style={styles.trustDetail}>{item.detail}</Text>
                </View>
              </View>
            ))}
          </View>

          {/* Consent Toggle */}
          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="Use my ChatGPT plan for meal logging"
            accessibilityState={{ checked: props.consentChecked, disabled: props.busy }}
            disabled={props.busy}
            onPress={() => {
              hapticSelection();
              props.onToggleConsent();
            }}
            style={styles.consent}
          >
            <View style={[styles.checkbox, props.consentChecked && styles.checkboxOn]}>
              {props.consentChecked ? <DoopIcon name="check" size={13} color={colors.onAccent} /> : null}
            </View>
            <Text style={styles.consentLabel}>Use my ChatGPT plan for meal logging</Text>
          </Pressable>

          {/* Primary OAuth Button */}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !props.consentChecked || props.busy }}
            disabled={!props.consentChecked || props.busy}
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
            <DoopIcon name="key" size={13} color={colors.muted} />
            <Text style={styles.pillLabel}>Use an API key instead</Text>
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
          <Text style={styles.microText}>Billed to the key’s owner · stays on this device</Text>
        </View>
      ) : null}

      {props.oauthNote ? (
        <View style={styles.noteLine}>
          <Text accessibilityLiveRegion="polite" style={styles.noteText}>
            {props.oauthNote}
          </Text>
        </View>
      ) : null}

      <Text style={styles.footer}>{FOOTER}</Text>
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
    fontSize: fontSize.t10,
    letterSpacing: 0.9,
    textTransform: 'uppercase',
    color: colors.muted,
    opacity: 0.65,
  },
  maskedKey: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: fontSize.t11,
    color: colors.muted,
    opacity: 0.8,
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
  modelRow: {
    minHeight: 46,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  modelRowLast: {
    borderBottomWidth: 0,
  },
  modelLabel: {
    ...fontFace('semibold'),
    fontSize: fontSize.t14,
    color: colors.ink,
    flex: 1,
    minWidth: 0,
  },
  modelLabelSelected: {
    ...fontFace('extrabold'),
    color: colors.accent,
  },
  modelTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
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
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  dangerPill: {
    borderColor: 'rgba(247,118,142,0.45)',
  },
  pillLabel: {
    ...fontFace('semibold'),
    fontSize: fontSize.t12,
    color: colors.muted,
  },
  dangerLabel: {
    ...fontFace('semibold'),
    fontSize: fontSize.t12,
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
  trustCopy: {
    flex: 1,
    gap: 1,
  },
  trustTitle: {
    ...fontFace('bold'),
    fontSize: fontSize.t13,
    color: colors.ink,
  },
  trustDetail: {
    ...fontFace('medium'),
    fontSize: fontSize.t12,
    color: colors.muted,
    opacity: 0.78,
    lineHeight: 17,
  },
  consent: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 10,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1,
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
    fontSize: fontSize.t13,
    color: colors.ink,
    flex: 1,
  },
  primary: {
    height: 46,
    borderRadius: radius.r12,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
  },
  primaryDisabled: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  primaryLabel: {
    ...fontFace('extrabold'),
    fontSize: fontSize.t13,
    color: colors.onAccent,
  },
  primaryLabelDisabled: {
    color: colors.muted,
    opacity: 0.65,
  },
  apiKeyToggle: {
    minHeight: 40,
    marginTop: 8,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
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
    fontSize: fontSize.t11,
    color: colors.muted,
    opacity: 0.76,
    lineHeight: 16,
    flexShrink: 1,
  },
  footer: {
    ...fontFace('medium'),
    fontSize: fontSize.t11,
    color: colors.muted,
    opacity: 0.68,
    lineHeight: 16,
    marginTop: 16,
    textAlign: 'center',
  },
  pressed: {
    opacity: 0.7,
  },
});
