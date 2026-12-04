# Manual test — the optional history import

What to do by hand, in a real browser, to be sure the optional-permission path works end to end. It needs a profile
with enough browsing to fold (a day is plenty), the extension loaded unpacked, and a vault open.

## 1. Before the permission

1. Load the extension unpacked (`extension/INSTALL.md`), then open the vault and unlock it.
2. Settings → **Collected links** → *Bring in this profile's browsing history*.
3. Expect: a new tab titled **Import this profile's history**, and in the vault one sentence — *A tab opened to ask
   for history permission. Come back here when it says it is done; this list fills itself.*
4. In the extension's own page (brave://extensions or chrome://extensions, Details), confirm **history** is *not* yet
   granted.

## 2. Granting it

5. On the import tab, press **Allow history and import** and accept the browser's prompt.
6. Expect: *N addresses brought in* with the merge, exclusion, cap and unreadable counts that apply.
7. Back in the vault (no reload needed), the collected section fills within a few seconds.

## 3. Refusing it

8. Remove the extension, reload it, open the vault and press the action again.
9. On the import tab press **Allow history and import**, and **deny** the prompt.
10. Expect: *History was not opened, so nothing was read. The collected list is unchanged.*, the list unchanged, and
    no history permission in the extensions page.

## 4. What must never happen

- No history read without the button: revoke the permission and watch the collected list stay the same across a
  reload and an hour of browsing.
- Nothing sent anywhere: with DevTools open on the import page, the network panel stays empty.
- The vault never claims it imported when the request was refused.
