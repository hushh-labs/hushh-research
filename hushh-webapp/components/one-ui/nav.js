// The one place that knows the address of every screen. In your own app, change only `to` and `nameOf`.
// The names on the left are the names of the boards on the design canvas.
export const ADDRESS = {
  Intro: 'splash', // Splash
  Carousel1: 'intro/plan-your-day', // Plan your day (carousel 1)
  Carousel2: 'intro/find-your-files', // Find your files (carousel 2)
  Carousel3: 'intro/stay-in-touch', // Stay in touch (carousel 3)
  Carousel4: 'intro/you-decide', // You decide (carousel 4)
  Flow1Login: 'login', // Login
  Flow2PhoneNumber: 'phone-number', // Phone number
  Flow3PhoneCode: 'phone-code', // Phone code
  FlowNumberLinked: 'number-connected', // Number already connected
  FlowPhoneLinked: 'phone-linked', // Phone already linked
  FlowSignInPrevious: 'previous-account/sign-in', // Sign in to previous account
  FlowAccountRecovered: 'previous-account/recovered', // Account recovered
  FlowReviewLogins: 'previous-account/logins', // Review previous logins
  FlowDeleteAccount: 'previous-account/delete', // Delete previous account
  FlowSetupName: 'setup/name', // Set up One: Name
  FlowSetupConnect: 'setup/connect', // Set up One: Connect
  FlowSetupStyle: 'setup/style', // Set up One: Style
  FlowSetupExtras: 'setup/more-options', // Set up One: More options
  FlowHostHome: 'setup/home', // Where your One lives
  FlowHostAi: 'setup/ai', // Choose your AI
  FlowHostYourCall: 'setup/your-call', // Your information, your call
  FlowHostVault: 'setup/vault', // Create your vault
  FlowVaultAlone: 'vault', // Create your vault, no steps
  Flow8RecoveryKey: 'recovery-key', // Save your recovery key
  FlowEmailBackup: 'email-backup', // Optional email backup
  Flow9Contacts: 'welcome', // Welcome, contacts
  Chat01Thread: 'chat/older', // Conversation, older messages
  Chat02History: 'chat/history', // Your chats
  Chat03Model: 'chat/model', // Choose a model
  Chat04Attach: 'chat/add', // Attach a file
  Chat05Files: 'chat/add/files', // One Files
  Chat06Wiki: 'chat/add/wiki', // Personal Wiki
  Chat07Activity: 'chat/agent/activity', // What One has done
  Chat08Tasks: 'chat/agent/tasks', // Your tasks
  Chat09Approvals: 'chat/agent/approvals', // Waiting for your yes
  Chat10Rename: 'chat/agent/rename', // Rename your agent
  Chat11Welcome: 'chat/new', // New chat
  Chat12Actions: 'chat', // Latest answer and its actions
  Chat13Thinking: 'chat/thinking', // One is thinking
  Chat14Rich: 'chat/answer', // Answer with a table and code
  Chat15Thought: 'chat/thought', // Thought process
  Chat16Email: 'chat/email', // Email draft
  Chat17Calendar: 'chat/event', // Calendar event
  Chat18Mail: 'chat/mail', // Mail summary
  Chat19Memory: 'chat/memory', // What One remembers
  Chat20Flowchart: 'chat/flowchart', // Flowchart and formula
  Chat21Attachment: 'chat/file', // File attached
  Chat22Reply: 'chat/reply', // Reply to an answer
};
const NAME = Object.fromEntries(Object.entries(ADDRESS).map(([name, slug]) => [slug, name]));

const APP_ROUTES = {
  Intro: '/',
  Flow1Login: '/login',
  Flow2PhoneNumber: '/register-phone',
  Flow3PhoneCode: '/register-phone',
  FlowNumberLinked: '/register-phone',
  FlowPhoneLinked: '/register-phone',
  FlowSignInPrevious: '/register-phone',
  FlowAccountRecovered: '/register-phone',
  FlowReviewLogins: '/register-phone',
  FlowDeleteAccount: '/register-phone',
  FlowHostHome: '/one/setup/cloud',
  FlowHostAi: '/one/setup/cloud',
  FlowHostYourCall: '/one/setup/cloud',
  FlowHostVault: '/one/setup/cloud',
  Flow9Contacts: '/one/welcome',
  Chat12Actions: '/',
};

/** The link to a screen. */
export const to = (name) => APP_ROUTES[name] || '#/' + ADDRESS[name];

/** The screen a link leads to, or '' when it leads to none of these screens. */
export const nameOf = (href) => {
  const value = String(href || '');
  if (!value) return '';
  if (value.startsWith('#/')) return NAME[value.slice(2)] || '';
  const path = value.split(/[?#]/, 1)[0];
  if (path === '/') return 'Intro';
  if (path === '/login') return 'Flow1Login';
  if (path === '/register-phone') return 'Flow2PhoneNumber';
  if (path === '/one/setup/cloud') return 'FlowHostHome';
  if (path === '/one/welcome') return 'Flow9Contacts';
  return NAME[path] || '';
};
