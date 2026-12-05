import { useState, type ReactElement } from "react";
import { Alert, Code, Group, Stack, Text } from "@mantine/core";
import { Button } from "../controls/Button.tsx";
import { isSafeBrowserUrl } from "../terminal-urls.ts";

/** The properties of a {@link SignInBanner}. */
export interface SignInBannerProps {
  /** Captured OAuth sign-in URL to open or copy. */
  readonly url: string;
  /** Dismisses the banner for the current session view. */
  readonly onDismiss: () => void;
}

/** Opens `url` in a fresh browser tab with `noopener,noreferrer` when its scheme is safe. */
export function openSignInWindow(url: string): void {
  if (isSafeBrowserUrl(url)) {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

/**
 * In-page banner surfacing a Claude sign-in URL from `/login` or `claude auth login` so the user can open or copy it even when popups are blocked or long terminal links wrap.
 */
export function SignInBanner({ url, onDismiss }: SignInBannerProps): ReactElement {
  const [copied, setCopied] = useState(false);

  const copyLink = (): void => {
    const clipboard: Clipboard | undefined =
      typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined) return;
    void clipboard.writeText(url).then(
      () => {
        setCopied(true);
      },
      () => undefined,
    );
  };

  return (
    <Alert
      id="sign-in-banner"
      role="status"
      color="terracotta"
      variant="light"
      radius="md"
      title="Claude sign-in requested"
    >
      <Stack gap="xs">
        <Text size="xs">
          Open the sign-in page in a new tab, authorise your account, then paste any confirmation
          code back into the terminal if prompted.
        </Text>
        <Code block>{url}</Code>
        <Group gap="xs" wrap="wrap">
          <Button
            id="open-sign-in"
            size="xs"
            variant="primary"
            onClick={() => {
              openSignInWindow(url);
            }}
          >
            Open sign-in page
          </Button>
          <Button id="copy-sign-in-link" size="xs" variant="plain" onClick={copyLink}>
            {copied ? "Copied" : "Copy link"}
          </Button>
          <Button size="xs" variant="plain" onClick={onDismiss}>
            Dismiss
          </Button>
        </Group>
      </Stack>
    </Alert>
  );
}
