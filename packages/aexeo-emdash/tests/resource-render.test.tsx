// @vitest-environment jsdom
import * as React from "react";
import { expect, it, vi } from "vitest";
import { useResource } from "../src/admin/use-resource.js";
import { mount } from "./admin-dom.js";

it("keeps the same loaded rows across pending and failed refreshes", async () => {
  const rows = Array.from({ length: 201 }, (_, index) => index);
  const render = vi.fn((props: { rows: number[] }) => <span>{props.rows.length}</span>);
  const List = React.memo(render);
  const load = vi.fn(async () => rows);
  let fail: () => void = () => { throw new Error("refresh did not start"); };
  const update = vi.fn(() => new Promise<never>((_, reject) => {
    fail = () => { reject(new Error("try later")); };
  }));
  function Page() {
    const { state, refresh } = useResource(load, update);
    return <>
      <button onClick={refresh}>{state.status}</button>
      {"data" in state && <List rows={state.data} />}
      {state.status === "ready" && state.notice}
    </>;
  }
  const page = await mount(<Page />);
  expect(render).toHaveBeenCalledTimes(1);
  await React.act(async () => page.querySelector("button")?.click());
  expect(page.textContent).toContain("refreshing");
  await React.act(async () => fail());
  expect(page.textContent).toContain("Refresh failed: try later");
  expect(render).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(1);
});
