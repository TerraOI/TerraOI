-- T-203 (#689, owner decision 2026-12-24): the chat history list reads one user's conversations.
--
-- chat_list_conversations_v1 filters on organisation and user and sorts by last activity. Without this
-- index it reads the conversations of every organisation. The function and its results do not change.

begin;

create index conversations_owner_activity_idx
  on public.conversations (organisation_id, user_id, last_activity_at desc);

commit;
