import type { ReactElement } from "react";
import { Button } from "../controls/Button.tsx";
import type { HostState, PermissionAnswer } from "../sdk-host.ts";
import * as styles from "./host.css.ts";

/** The properties of a {@link HostPanel}. */
export interface HostPanelProps {
  /** What the page holds as the SDK host of the run in flight. */
  readonly host: HostState;
  readonly onAnswer: (requestId: string, answer: PermissionAnswer) => void;
  readonly onEndInput: () => void;
}

/** The longest input a permission request shows. */
const INPUT_LIMIT = 200;

/** What the page shows while it hosts a run as an SDK host: each permission request the CLI is waiting on, with Allow and Deny, what the CLI asked the page to show, and the control that ends the run's input so it finishes and exits. */
export function HostPanel({ host, onAnswer, onEndInput }: HostPanelProps): ReactElement {
  return (
    <section id="host" className={styles.panel} aria-label="SDK host">
      {host.pending.map((request) => (
        <div key={request.requestId} className={styles.request} data-request={request.requestId}>
          <span className={styles.asked}>
            {request.toolName} {JSON.stringify(request.input).slice(0, INPUT_LIMIT)}
          </span>
          <Button
            onPress={() => {
              onAnswer(request.requestId, "allow");
            }}
          >
            Allow
          </Button>
          <Button
            onPress={() => {
              onAnswer(request.requestId, "deny");
            }}
          >
            Deny
          </Button>
        </div>
      ))}
      {host.shown.length === 0 ? null : (
        <ul id="host-shown" className={styles.shown}>
          {host.shown.map((text, index) => (
            <li key={`${String(index)}:${text}`}>{text}</li>
          ))}
        </ul>
      )}
      <Button id="end-input" isDisabled={host.ended} onPress={onEndInput}>
        End input
      </Button>
    </section>
  );
}
