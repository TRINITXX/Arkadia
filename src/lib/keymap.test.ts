import { describe, it, expect } from "vitest";
import type React from "react";
import {
  clipboardChord,
  describeKeyEvent,
  isImagePasteKey,
  isTextEntry,
  keyEventToBytes,
  remotePasteKeyAction,
  remotePasteStep,
} from "@/lib/keymap";

const ev = (o: Partial<React.KeyboardEvent>) => o as React.KeyboardEvent;

describe("describeKeyEvent", () => {
  it("labels Shift+Tab", () => {
    expect(describeKeyEvent(ev({ shiftKey: true, key: "Tab" }))).toBe(
      "Shift+Tab",
    );
  });

  it("uppercases a Ctrl+letter combo", () => {
    expect(describeKeyEvent(ev({ ctrlKey: true, key: "c" }))).toBe("Ctrl+C");
  });

  it("names bare special keys with symbols", () => {
    expect(describeKeyEvent(ev({ key: "Escape" }))).toBe("Esc");
    expect(describeKeyEvent(ev({ key: "ArrowUp" }))).toBe("↑");
  });

  it("orders modifiers Ctrl, Alt, Shift, Meta", () => {
    expect(
      describeKeyEvent(
        ev({ ctrlKey: true, altKey: true, shiftKey: true, key: "k" }),
      ),
    ).toBe("Ctrl+Alt+Shift+K");
  });
});

describe("keyEventToBytes", () => {
  it("sends Ctrl+Enter as CSI u so it differs from a bare Enter", () => {
    const decode = (b: Uint8Array | null) => new TextDecoder().decode(b!);
    expect(decode(keyEventToBytes(ev({ ctrlKey: true, key: "Enter" })))).toBe(
      "\x1b[13;5u",
    );
    expect(decode(keyEventToBytes(ev({ key: "Enter" })))).toBe("\r");
  });

  it("keeps Ctrl+Shift+Enter as the Shift+Enter newline", () => {
    const decode = (b: Uint8Array | null) => new TextDecoder().decode(b!);
    expect(
      decode(
        keyEventToBytes(ev({ ctrlKey: true, shiftKey: true, key: "Enter" })),
      ),
    ).toBe("\x1b\r");
  });
});

describe("keyEventToBytes on macOS", () => {
  const text = (o: Partial<React.KeyboardEvent>) => {
    const b = keyEventToBytes(ev(o), true);
    return b && new TextDecoder().decode(b);
  };

  it("never types a Cmd chord into the shell", () => {
    expect(keyEventToBytes(ev({ metaKey: true, key: "a" }), true)).toBeNull();
    expect(keyEventToBytes(ev({ metaKey: true, key: "c" }), true)).toBeNull();
    expect(keyEventToBytes(ev({ metaKey: true, key: "v" }), true)).toBeNull();
    expect(
      keyEventToBytes(ev({ metaKey: true, key: "Enter" }), true),
    ).toBeNull();
  });

  it("maps Cmd+Left, Cmd+Right and Cmd+Backspace to Ctrl+A, Ctrl+E, Ctrl+U", () => {
    expect(text({ metaKey: true, key: "ArrowLeft" })).toBe("\x01");
    expect(text({ metaKey: true, key: "ArrowRight" })).toBe("\x05");
    expect(text({ metaKey: true, key: "Backspace" })).toBe("\x15");
  });

  it("keeps Ctrl+letter as a control character, Ctrl+C as ^C", () => {
    expect(text({ ctrlKey: true, key: "c" })).toBe("\x03");
    expect(text({ ctrlKey: true, key: "f" })).toBe("\x06");
  });

  it("types the character Option composes, for the French keyboard", () => {
    for (const key of ["|", "~", "{", "}", "[", "]", "\\"]) {
      expect(text({ altKey: true, key })).toBe(key);
    }
  });

  it("keeps the Mac word and line habits on Option", () => {
    expect(text({ altKey: true, key: "ArrowLeft" })).toBe("\x1bb");
    expect(text({ altKey: true, key: "ArrowRight" })).toBe("\x1bf");
    expect(text({ altKey: true, key: "Backspace" })).toBe("\x1b\x7f");
  });

  it("leaves Windows unchanged: Alt+letter is ESC + letter, Meta is not special", () => {
    const win = (o: Partial<React.KeyboardEvent>) => {
      const b = keyEventToBytes(ev(o), false);
      return b && new TextDecoder().decode(b);
    };
    expect(win({ altKey: true, key: "v" })).toBe("\x1bv");
    expect(win({ metaKey: true, key: "ArrowLeft" })).toBe("\x1b[D");
  });
});

describe("clipboardChord", () => {
  const press = (o: Partial<React.KeyboardEvent>) =>
    ({ ctrlKey: false, altKey: false, metaKey: false, key: "", ...o }) as Pick<
      React.KeyboardEvent,
      "ctrlKey" | "altKey" | "metaKey" | "key"
    >;

  it("is Cmd+C and Cmd+V on macOS, never Ctrl", () => {
    expect(clipboardChord(press({ metaKey: true, key: "c" }), true)).toBe(
      "copy",
    );
    expect(clipboardChord(press({ metaKey: true, key: "v" }), true)).toBe(
      "paste",
    );
    expect(clipboardChord(press({ ctrlKey: true, key: "c" }), true)).toBeNull();
    expect(clipboardChord(press({ ctrlKey: true, key: "v" }), true)).toBeNull();
  });

  it("is Ctrl+C and Ctrl+V elsewhere, never Meta", () => {
    expect(clipboardChord(press({ ctrlKey: true, key: "C" }), false)).toBe(
      "copy",
    );
    expect(clipboardChord(press({ ctrlKey: true, key: "v" }), false)).toBe(
      "paste",
    );
    expect(
      clipboardChord(press({ metaKey: true, key: "v" }), false),
    ).toBeNull();
    expect(
      clipboardChord(press({ ctrlKey: true, altKey: true, key: "v" }), false),
    ).toBeNull();
  });
});

describe("isImagePasteKey", () => {
  it("is Alt+V, and Option+V on the Mac where the key is the composed √", () => {
    for (const mac of [false, true]) {
      expect(
        isImagePasteKey(ev({ altKey: true, key: "v", code: "KeyV" }), mac),
      ).toBe(true);
    }
    expect(
      isImagePasteKey(ev({ altKey: true, key: "√", code: "KeyV" }), true),
    ).toBe(true);
  });

  it("goes by the key's place on the Mac only", () => {
    // Alt+K in Dvorak on Windows: the key sits where QWERTY has V.
    expect(
      isImagePasteKey(ev({ altKey: true, key: "k", code: "KeyV" }), false),
    ).toBe(false);
    // Alt+V in Dvorak on Windows: the letter counts, wherever it sits.
    expect(
      isImagePasteKey(ev({ altKey: true, key: "v", code: "Period" }), false),
    ).toBe(true);
  });

  it("is no other chord", () => {
    expect(isImagePasteKey(ev({ key: "v", code: "KeyV" }))).toBe(false);
    expect(isImagePasteKey(ev({ ctrlKey: true, key: "v", code: "KeyV" }))).toBe(
      false,
    );
    // AltGr (Ctrl+Alt) composes characters.
    expect(
      isImagePasteKey(
        ev({ ctrlKey: true, altKey: true, key: "v", code: "KeyV" }),
      ),
    ).toBe(false);
    expect(isImagePasteKey(ev({ altKey: true, key: "b", code: "KeyB" }))).toBe(
      false,
    );
  });
});

describe("remotePasteKeyAction", () => {
  const press = (o: Partial<React.KeyboardEvent>) =>
    ev({ key: "v", code: "KeyV", ...o });

  it("is the image paste on Alt+V, Option+V included", () => {
    expect(remotePasteKeyAction(press({ altKey: true }), false)).toBe("image");
    expect(remotePasteKeyAction(press({ altKey: true, key: "√" }), true)).toBe(
      "image",
    );
  });

  it("is the paste on Ctrl+V, Shift allowed, and Cmd+V on the Mac", () => {
    expect(remotePasteKeyAction(press({ ctrlKey: true }), false)).toBe("paste");
    expect(
      remotePasteKeyAction(press({ ctrlKey: true, shiftKey: true }), false),
    ).toBe("paste");
    expect(remotePasteKeyAction(press({ metaKey: true }), true)).toBe("paste");
  });

  it("is the image paste on a plain Ctrl+V on the Mac only", () => {
    expect(remotePasteKeyAction(press({ ctrlKey: true }), true)).toBe("image");
    expect(
      remotePasteKeyAction(press({ ctrlKey: true, shiftKey: true }), true),
    ).toBeNull();
    expect(
      remotePasteKeyAction(press({ ctrlKey: true, altKey: true }), true),
    ).toBeNull();
  });

  it("leaves every other key alone", () => {
    expect(remotePasteKeyAction(press({}), false)).toBeNull();
    expect(remotePasteKeyAction(press({}), true)).toBeNull();
    expect(remotePasteKeyAction(press({ metaKey: true }), false)).toBeNull();
    expect(
      remotePasteKeyAction(press({ ctrlKey: true, key: "c", code: "KeyC" })),
    ).toBeNull();
  });
});

describe("remotePasteStep", () => {
  it("pastes text at once, even while an image is on its way", () => {
    expect(remotePasteStep("paste", true, false, true)).toBe("replay");
    expect(remotePasteStep("paste", true, true, false)).toBe("replay");
  });

  it("sends the image when the clipboard holds no text", () => {
    expect(remotePasteStep("paste", false, false, false)).toBe("image");
    expect(remotePasteStep("image", false, false, false)).toBe("image");
  });

  it("drops a repeat, or an image key while one is on its way", () => {
    expect(remotePasteStep("paste", false, false, true)).toBe("drop");
    expect(remotePasteStep("image", false, true, false)).toBe("drop");
    expect(remotePasteStep("image", false, false, true)).toBe("drop");
  });
});

describe("isTextEntry", () => {
  it("is a field the user types in", () => {
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
      expect(isTextEntry({ tagName } as unknown as EventTarget)).toBe(true);
    }
    expect(
      isTextEntry({
        tagName: "DIV",
        isContentEditable: true,
      } as unknown as EventTarget),
    ).toBe(true);
  });

  it("is not the terminal itself", () => {
    expect(
      isTextEntry({
        tagName: "DIV",
        isContentEditable: false,
      } as unknown as EventTarget),
    ).toBe(false);
    expect(isTextEntry(null)).toBe(false);
  });
});
