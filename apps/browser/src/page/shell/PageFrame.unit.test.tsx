// @vitest-environment jsdom
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { PageFrame } from "./PageFrame.tsx";

afterEach(cleanup);

describe("PageFrame", () => {
  it("places each slot, with the files under their heading", () => {
    renderWithMantine(
      <PageFrame
        header={<p>head</p>}
        transcript={<p>talk</p>}
        files={<p>listing</p>}
        composer={<p>box</p>}
      >
        <p>extra</p>
      </PageFrame>,
    );

    for (const text of ["head", "talk", "box", "extra"])
      expect(screen.getByText(text)).toBeTruthy();
    const side = screen.getByRole("complementary");
    expect(within(side).getByRole("heading", { name: "Files in /work" })).toBeTruthy();
    expect(within(side).getByText("listing")).toBeTruthy();
  });
});
