# Console information architecture

This document owns what each Console destination shows and where a thing can be
opened. [`design/DESIGN.md`](../design/DESIGN.md) owns how it looks, and
[`console-api.md`](console-api.md) owns the HTTP interface to each view. A new
destination ships with its API path.

The rule: **each thing has one list and one detail page. Every other screen
links to it with a count.** A second rendering of a list, or a second page for
the same item, is a bug even when both are correct. A destination that shows
another's list draws it with the same component, never a copy (Agents shows
Bridge's live runs and CLI sessions this way).

No destination, page, list or figure is removed without the maintainer's
explicit approval of that removal. Unifying the Console means one
implementation behind every page that shows a thing, never fewer pages.

This is the contract the Console is being moved onto. Until the last change
lands, a route that still differs from it is unfinished work, not an exception.

Pi appears as `pi` in the Work agent picker, Agents, session filters and
session details. Selecting Pi leaves the other agents and their defaults
unchanged. Pi session timelines show user and assistant text and tool
calls and results, omitting internal reasoning and system prompts.

OpenClaw appears as `openclaw`, and a Goose job's session as `goose`,
wherever a session names its agent. Their timelines follow the same rules as
Pi's; a Goose timeline also ends with the reason its job failed. OpenClaw is not
a Work agent and has no entry in the agent picker. No OpenClaw session reaches the Console yet: LCARS can read
them on their host but does not collect them.

## Contents

Each part has its own file, so changes to different parts do not collide. Read
only the part you need, and add new material to the part that owns it.

| Part                                              | Covers                                                     | Sections                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [Destinations](console-ia/destinations.md)        | Every destination, its workspace and Settings              | Destinations, Settings                                                         |
| [Developer journeys](console-ia/journeys.md)      | The paths a developer follows across pages                 | Developer journeys                                                             |
| [Lists and pages](console-ia/lists-and-pages.md)  | The one list and one detail page of each thing             | Agents, One home per list, One detail page per thing                           |
| [Figures](console-ia/figures.md)                  | Where each count and figure is computed and shown          | Figures, Moving a list or a figure, Factory Performance                        |
| [One scaffold](console-ia/scaffold.md)            | The shared page frame, rows, tables, CSS names and filters | One scaffold                                                                   |
| [Local sessions](console-ia/local-sessions.md)    | Blocked sessions, messages and handoff                     | Local sessions that need you, Message a local session, Local and fleet handoff |
| [Work questions and failures](console-ia/work.md) | Shared questions, failure groups and acceptance            | Shared Work questions, Failure groups and acceptance in Work                   |

## Changing this

Every Console feature starts here, before any code: a new destination,
list, detail route, figure or Bridge summary is specified in this document
(and drawn in the design prototype, `design/README.md`) first, then built to
match. State the thing it owns and check the tables above: if the thing
already has a home, extend that home instead.
