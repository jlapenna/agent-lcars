import { type HostHarness } from './host-harness';

export interface HarnessTerminal {
  /**
   * What proves a running session is the one to deliver to: a Codex thread
   * looked up by id, the herdr-core terminal and foreground process its
   * hooks recorded, or only its own attachment over `notices.sock`.
   */
  readonly addressedBy: 'codex-thread' | 'herdr-terminal' | 'attachment';
  /** Text typed while a turn is running is queued as input. */
  readonly acceptsInputWhileWorking: boolean;
  /**
   * herdr-core reads this harness's status from the screen, which can freeze
   * on `working`; a newer LCARS stop event overrides it.
   */
  readonly stopOverridesScreenStatus: boolean;
  /**
   * Opening another conversation in the same process is reported at once, so
   * a host can tell that a quiet session still holds its terminal.
   */
  readonly reportsConversationSwitch: boolean;
}

export const HARNESS_TERMINAL: Readonly<Record<HostHarness, HarnessTerminal>> =
  {
    claude: {
      addressedBy: 'herdr-terminal',
      acceptsInputWhileWorking: true,
      stopOverridesScreenStatus: false,
      reportsConversationSwitch: true,
    },
    codex: {
      addressedBy: 'codex-thread',
      acceptsInputWhileWorking: false,
      stopOverridesScreenStatus: false,
      reportsConversationSwitch: true,
    },
    opencode: {
      addressedBy: 'herdr-terminal',
      acceptsInputWhileWorking: false,
      stopOverridesScreenStatus: true,
      reportsConversationSwitch: false,
    },
    agy: {
      addressedBy: 'herdr-terminal',
      acceptsInputWhileWorking: true,
      stopOverridesScreenStatus: true,
      reportsConversationSwitch: false,
    },
    pi: {
      addressedBy: 'herdr-terminal',
      acceptsInputWhileWorking: false,
      stopOverridesScreenStatus: false,
      reportsConversationSwitch: false,
    },
    openclaw: {
      addressedBy: 'attachment',
      acceptsInputWhileWorking: false,
      stopOverridesScreenStatus: false,
      reportsConversationSwitch: false,
    },
  };
