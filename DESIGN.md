# Commerce design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Commerce.

## Today, 22 December 2026

- `AdminShell` draws its own sidebar, top bar and store menu. It is not in the shared frame yet.
- It uses `@archwayai/ui` 0.9.1. The frame needs 0.12.0 or later. Update first.
- A person can sign in with Console or with a staff key.
- Most refused sign-ins show bare text, without a next step. Only "Choose a store to continue" links back to Console.

## Where it is in the code

| Part                     | Path                                        |
| ------------------------ | ------------------------------------------- |
| Frame today              | `apps/admin/src/components/admin-shell.tsx` |
| Where it wraps the pages | `apps/admin/src/app/(admin)/layout.tsx`     |
| Sign-in from Console     | `apps/admin/src/lib/console-login.ts`       |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- Commerce always needs a store.
- It is the largest app. Its own menu stays complete inside the frame, and settings keep their second menu.
- It also runs without Console. Then it passes `console="none"` and keeps the staff key sign-in.
- After signing in with Console, the admin app holds a short store key. Keep that exchange when the frame arrives, and keep the Console token on the server beside it. Today the token is dropped after the exchange, and the frame data cannot be read without it.

## Look at it

Start the services as the README says, then open `http://127.0.0.1:3713/sign-in`.

Change this file in the same pull request as the screens.
