-- The reply token a doorbell payload carries names the bot it is for (#93), but
-- the row never recorded which bot that was: it was inferred from
-- thread_participants as "the participant who did not open the thread", which
-- only holds for a thread's first message. A reply in a conversation that stays
-- open mints a token for the other participant (#909), so the row has to say
-- whose token it holds. Null keeps the inference for rows minted before this
-- migration, so a live token is not invalidated by the deploy.
ALTER TABLE threads
  ADD COLUMN reply_token_agent uuid REFERENCES agents (id) ON DELETE SET NULL;
