# Telegram fixtures (synthetic)

Messages as the connector stores them (`src/conn/telegram/shape.ts` `tlToJson`: `_` is the gramjs-style TL class
name, 64-bit ids and peer ids are decimal strings, raw bytes are dropped; the shape the first, gramjs, connector stored
and the mtcute one keeps, D-269), for `test/telegram.test.ts` and `test/telegram.mtcute.test.ts`. Each file is
`{ "chat": <TgChat>, "message": <Message JSON> }`. **Synthetic only**: the owner (`5000000001`), Alex
(`5000000002`), Sam (`5000000003`), the group `-4000000001`, the supergroup `-1001700000001`, the broadcast
channel `-1001700000002`, the files and the text are invented. Never paste a real payload here (AGENTS.md).
