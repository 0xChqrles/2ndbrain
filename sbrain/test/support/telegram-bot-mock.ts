// The Telegram Bot API stand-in lives with the replay harness (src/cli/replay/telegram-mock.ts), which uses it outside
// the tests too; re-exported here for the tests.

export { MOCK_TOKEN, TelegramBotMock, type MockCall } from '../../src/cli/replay/telegram-mock.js';
