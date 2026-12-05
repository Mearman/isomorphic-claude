import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { SignInBanner } from "./SignInBanner.tsx";

/** In-page sign-in action banner displayed when an interactive `/login` or `claude auth login` flow emits an OAuth URL. */
const meta = {
  title: "Shell/SignInBanner",
  component: SignInBanner,
  args: {
    url: "https://claude.ai/oauth/authorize?code=true&client_id=example&redirect_uri=http%3A%2F%2F127.0.0.1%3A5173%2Fcb",
    onDismiss: fn<() => void>(),
  },
} satisfies Meta<typeof SignInBanner>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Default sign-in banner with Open, Copy, and Dismiss controls. */
export const Default: Story = {};
