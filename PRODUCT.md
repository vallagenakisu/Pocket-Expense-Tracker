# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Next.js progressive web app, Supabase backend, IndexedDB for offline data.

## Users

People who want a simple way to track their money and understand their spending. The app is designed for use on phones, including installation to an iPhone home screen.

## Product Purpose

Pocket helps people record money added and expenses, see their current balance, review recent spending, and understand where their money goes. Users can create multiple savings goals with daily, monthly, or yearly targets and record contributions toward each goal.

## Positioning

Pocket keeps personal money tracking focused on manual money-in and money-out entries, a clear balance, simple spending reports, and savings-goal progress. It is intended to remain usable offline and synchronize with Supabase when connectivity returns.

## Operating Context

People use Pocket on a phone, often through an iPhone home-screen shortcut. They enter money added or an expense with its purpose and category, review recent expenses, and open reports or goals from bottom navigation. Expense categories can be added by the user. The initial product intent is to register an expense before spending; whether the app should enforce a planned-expense workflow remains open.

## Capabilities and Constraints

- Track income and expenses and calculate the balance from recorded entries.
- Store entries and user-created categories locally for offline access; synchronize with Supabase when online and signed in.
- Show recent expense history and spending reports by category.
- Support multiple daily, monthly, or yearly savings goals, with manual contributions and progress.
- Keep the main workflow simple and mobile-friendly.
- The app is a web PWA rather than a native iOS application.

## Evidence on Hand

The repository contains a Next.js app with the Home, Reports, and Goals views; IndexedDB storage; Supabase client configuration; and a Supabase schema. No user-provided brand assets, validated customer research, or external proof claims are present. Do not fabricate them.

## Product Principles

- Make the balance and recent expenses quick to understand.
- Keep routine money entry short and clear.
- Let users choose categories and create multiple savings goals.
- Preserve access to locally saved data when offline and synchronize when possible.
- Prefer clear spending information over complexity.
