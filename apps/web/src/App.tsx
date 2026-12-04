import { MessageSquarePlus } from "lucide-react";
import { ActivityView } from "./components/ActivityView.tsx";
import { Chat } from "./components/Chat.tsx";
import { Setup, SignIn } from "./components/Gate.tsx";
import { PortfolioView } from "./components/PortfolioView.tsx";
import { Settings } from "./components/Settings.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Empty } from "./components/ui.tsx";
import { WalletPanel } from "./components/WalletPanel.tsx";
import { AppProvider, useApp } from "./state.tsx";

function Main() {
  const { view, live } = useApp();
  return (
    <main className="main">
      {!live ? <div className="offline">Reconnecting to the app…</div> : null}
      {view.kind === "settings" ? (
        <Settings />
      ) : view.kind === "activity" ? (
        <ActivityView />
      ) : view.kind === "portfolio" ? (
        <PortfolioView back={view.back} />
      ) : view.id ? (
        <Chat key={view.id} id={view.id} />
      ) : (
        <div className="welcome">
          <MessageSquarePlus size={28} />
          <Empty>Start a new conversation, or pick one on the left.</Empty>
        </div>
      )}
    </main>
  );
}

function Root() {
  const { status, signedIn } = useApp();
  if (!status) return <div className="boot">Connecting to the app…</div>;
  if (status.needsSetup) return <Setup />;
  if (!signedIn || status.wallet === "sealed") return <SignIn />;
  return (
    <div className="shell">
      <Sidebar />
      <Main />
      <WalletPanel />
    </div>
  );
}

export function App() {
  return (
    <AppProvider>
      <Root />
    </AppProvider>
  );
}
