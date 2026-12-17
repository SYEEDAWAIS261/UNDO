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

## Roles

| Role | Can do |
| --- | --- |
| Viewer | See activity, history and incidents |
| Member | Also request restores and handle incidents |
| Owner | Also approve restores and manage keys, integrations, rules, people and settings |
