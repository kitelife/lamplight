/**
 * Opening addresses outside the reader: a clicked link goes to the system's
 * browser, and the whole document opens with the program that handles its
 * kind (or the browser for a web page).
 */
import { isMyGo } from "mygo-runtime";
import { Shell } from "@/mygo";

const inApp = isMyGo();

/** Links leave the reader and open in the system's default application. */
export const openExternal = (url: string): void => {
  if (!inApp) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  void Shell.openExternal(url).catch((err) => console.error("open external link:", err));
};

/** Open a document's address outside the app: a web page in the browser,
 *  a local file with the program that handles its kind. */
export const openLocationExternally = (address: string): void => {
  if (!inApp) {
    if (/^https?:\/\//i.test(address)) window.open(address, "_blank", "noopener,noreferrer");
    return;
  }
  void Shell.openDocument(address).catch((err) => console.error("open document externally:", err));
};
