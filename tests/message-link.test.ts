// The address of a message and its file, however another app wrote it (Ümit #44209), as the page and the Hub read it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { messageLink } from "../packages/server/message-link";
import { startHub, type TestHub } from "./support/hub";

let hub: TestHub;
beforeAll(() => void (hub = startHub({ humans: ["carol"] })));
afterAll(() => hub.stop());

test("a message's address names its number, and its file when it has one", () => {
  const file = { seq: 123, fileId: "f_ab12" };
  for (const address of ["#/m/123?file=f_ab12", "#/m/123%3Ffile=f_ab12", "#/m/123%3ffile%3df_ab12", "/%23/m/123%3Ffile%3Df_ab12", "/%23%2Fm%2F123%3Ffile%3Df_ab12", "/#/m/123?x=1&file=f_ab12"]) expect(messageLink(address)).toEqual(file);
  // Copied from a published version, it names that as well (Can #44376).
  for (const address of ["#/m/123?file=f_ab12&published=7", "/%23/m/123%3Ffile%3Df_ab12%26published%3D7"]) expect(messageLink(address)).toEqual({ ...file, published: 7 });
  for (const address of ["#/m/123?file=f_ab12&published=x", "#/m/123?file=f_ab12&published=7x"]) expect(messageLink(address)).toEqual(file);
  for (const address of ["#/m/123", "#/m/#123", "#/m/123?file=", "#/m/123?file=../x", "/%23/m/123?x=%zz"]) expect(messageLink(address)).toEqual({ seq: 123 });
  for (const address of ["", "/", "#/c/all", "#/m/", "#/m/12x", "/m/123", "//evil.example/%23/m/123", "/x/%23/m/1"]) expect(messageLink(address)).toBeUndefined();
});

test("the Hub leads an address whose # was written as %23 to the page, and nowhere else", async () => {
  const asked = async (path: string): Promise<[number, string | null]> => {
    const res = await fetch(hub.url + path, { redirect: "manual" });
    return [res.status, res.headers.get("location")];
  };
  expect(await asked("/%23/m/123%3Ffile%3Df_ab12")).toEqual([302, "/#/m/123?file=f_ab12"]);
  expect(await asked("/%23/m/123?file=f_ab12")).toEqual([302, "/#/m/123?file=f_ab12"]);
  expect(await asked("/%23/m/123%3Ffile%3Df_ab12%26published%3D7")).toEqual([302, "/#/m/123?file=f_ab12&published=7"]);
  expect(await asked("/%23/m/123")).toEqual([302, "/#/m/123"]);
  expect(await asked("/%23/m/123%3Ffile%3Df_ab12%26to%3Dhttps://evil.example")).toEqual([302, "/#/m/123?file=f_ab12"]);
  for (const path of ["//evil.example/%23/m/123", "/%23//evil.example", "/%23/c/all", "/https://evil.example/%23/m/1"]) expect((await asked(path))[0]).toBe(404);
});
