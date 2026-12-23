import { useEffect, useRef } from "react";

import type { Strings } from "../i18n.ts";
import { displayAddress, shortAddress } from "../chats.ts";
import { usePlatform } from "../PlatformProvider.tsx";

/**
 * Read-only demo chat. Demo data never enters the kernel, so this screen only
 * replays the bundled sample lines: there is no input row and no send path —
 * nothing here can fabricate a sent message.
 */
export function DemoChatScreen({
  t,
  address,
  onBack,
}: {
  t: Strings;
  address: string;
  onBack: () => void;
}) {
  const backRef = useRef(onBack);
  useEffect(() => {
    backRef.current = onBack;
  }, [onBack]);

  // Like ChatScreen, a chat page always consumes the system back press and
  // returns to the list; falling through would finish the Activity.
  const platform = usePlatform();
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        backRef.current();
        return true;
      }),
    [platform],
  );

  const rows: { mine: boolean; text: string }[] = [];
  const incoming = t.demo.incoming;
  const outgoing = t.demo.outgoing;
  for (let index = 0; index < Math.max(incoming.length, outgoing.length); index += 1) {
    if (incoming[index]) {
      rows.push({ mine: false, text: incoming[index] });
    }
    if (outgoing[index]) {
      rows.push({ mine: true, text: outgoing[index] });
    }
  }

  return (
    <div className="page">
      <div className="content chat">
        <div className="chat-head">
          <button
            className="icon-btn"
            type="button"
            aria-label={t.back}
            data-native-action="back"
            onClick={() => backRef.current()}
          >
            ←
          </button>
          <div className="chat-title">
            <h1>{shortAddress(address)}</h1>
            <div className="chat-address mono">{displayAddress(address)}</div>
          </div>
          <span className="demo-badge">{t.demo.badge}</span>
        </div>

        <div className="demo-notice" role="status">
          {t.demo.chatNotice}
        </div>

        <div className="messages-wrap">
          <div className="messages">
            <div className="messages-inner">
              {rows.map((row, index) => (
                <div
                  className={`msg ${row.mine ? "me" : "them"}`}
                  key={`${row.mine ? "out" : "in"}-${index}`}
                >
                  <div className="body">
                    <span>{row.text}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
