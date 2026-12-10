import { BackHeader, goBackOrReplace, Page } from '../src/ui/components/primitives';
import { AISection } from '../src/ui/components/settings';

export default function ChatGPT() {
  return (
    <Page>
      <BackHeader title="ChatGPT" onBack={() => goBackOrReplace('/settings')} />
      <AISection />
    </Page>
  );
}
