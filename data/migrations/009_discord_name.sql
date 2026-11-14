-- Cache the Discord display name resolved by the bot for the team builder.
ALTER TABLE players ADD COLUMN discord_name TEXT;
