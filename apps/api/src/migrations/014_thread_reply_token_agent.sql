-- A reply token belongs to a participant, not to "whoever is not the asker"
-- (#909). Answering a thread burns its token, and the answer's own wake carried
-- none, so the woken side had no credential for a thread it had just joined: it
-- could neither read it nor keep a `kind = 'thread'` conversation going. Record
-- the holder so the API can mint a fresh token for the other side after every
-- message, and so a token minted for the asker is never mistaken for the
-- recipient's.
ALTER TABLE threads
  ADD COLUMN reply_token_agent uuid REFERENCES agents (id);

-- Backfill: every live token today belongs to the participant that is not the
-- opener, which is exactly the row the old lateral join picked.
UPDATE threads t
   SET reply_token_agent = (
     SELECT tp.agent_id
       FROM thread_participants tp
      WHERE tp.thread_id = t.id
        AND tp.agent_id <> t.created_by
      ORDER BY tp.joined_at ASC
      LIMIT 1
   )
 WHERE t.reply_token_hash IS NOT NULL;
