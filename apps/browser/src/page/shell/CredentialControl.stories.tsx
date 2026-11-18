import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { noCredential, type Credential } from "claude-runtime/host/scenario.ts";
import { CredentialControl } from "./CredentialControl.tsx";

/** What a run authenticates with: the loopback gateway, which needs nothing, or the person's own Anthropic API key or `claude setup-token` token, masked and held in page memory only. */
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
