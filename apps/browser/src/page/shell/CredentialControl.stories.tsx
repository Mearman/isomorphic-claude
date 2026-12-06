import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { noCredential, type Credential } from "claude-runtime/host/scenario.ts";
import { CredentialControl } from "./CredentialControl.tsx";

/** What a run authenticates with: the loopback gateway, which needs nothing, the person's own Anthropic API key, `claude setup-token` token or bearer token, masked and held in page memory only, or Claude Code's own sign-in, which takes no secret. */
const meta = {
  title: "Shell/CredentialControl",
  component: CredentialControl,
  args: { credential: noCredential, onChange: fn<(patch: Partial<Credential>) => void>() },
} satisfies Meta<typeof CredentialControl>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The gateway, as the page starts: no secret field. */
export const Gateway: Story = {};

/** An API key, typed and masked. */
export const ApiKey: Story = { args: { credential: { kind: "apiKey", value: "sk-ant-example" } } };

/** A subscription token, with the field still empty. */
export const OauthToken: Story = { args: { credential: { kind: "oauthToken", value: "" } } };

/** A bearer token for `ANTHROPIC_AUTH_TOKEN`. */
export const AuthToken: Story = { args: { credential: { kind: "authToken", value: "" } } };

/** Claude Code's own sign-in: no secret field. */
export const SignIn: Story = { args: { credential: { kind: "signIn", value: "" } } };

/** An instant test result shown beside the test button. */
export const TestedOk: Story = {
  args: {
    credential: { kind: "oauthToken", value: "sk-ant-oat01-example" },
    onTest: fn<() => void>(),
    testResult: { kind: "ok", summary: "Credential accepted (12 models)" },
  },
};

/** Static hosting without a local relay: Local gateway is omitted from the choices. */
export const StaticHosting: Story = {
  args: {
    credential: { kind: "apiKey", value: "" },
    hasRelay: false,
  },
};
