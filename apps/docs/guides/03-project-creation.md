# Project creation

A project holds the keys, history and rules of one application in one environment. Create separate projects for development, staging and production, so test data never mixes with real data.

1. Open **Projects**, then **New project**.
2. Enter a name and choose the environment.
3. Choose how your application receives restores:
   - **SDK worker**: your application asks UNDO for approved restores. It needs no public URL.
   - **Webhook**: UNDO calls a URL of your application.
4. Copy the keys. The secret key is shown only once.

## Settings

| Setting | What it does |
| --- | --- |
| Keep history for | Older events are deleted permanently. Your plan sets the maximum |
| Never record these fields | Removes fields before anything is stored |
| Who can approve restores | Owners, owners and members, or an owner other than the person who asked |
| Let API keys approve | Off by default. Lets your own code restore without a person |
| Ask for a new authenticator code before a person approves a restore | Off by default. See below |

### A new code before approving

With this setting on, a person who approves a restore, a group of restores or the restores of an incident first enters a new code from their authenticator app. The code then counts for 5 minutes (the operator can choose 1 to 30) in the browser where it was entered, not on other devices. Recovery codes are not accepted.

- People without two-factor authentication can still request restores, but not approve them.
- Turning the setting on needs two-factor authentication on your own account. Turning it on or off asks for a new code.
- While it is on, letting API keys approve, and creating or rotating a key with **Approve restores**, also ask for a new code.
- API keys cannot enter codes. If **Let API keys approve** is on, a key still approves the restores that keys requested without one.
- It is available on every plan.

## Roles

| Role | Can do |
| --- | --- |
| Viewer | See activity, history and incidents |
| Member | Also request restores and handle incidents |
| Owner | Also approve restores and manage keys, integrations, rules, people and settings |
