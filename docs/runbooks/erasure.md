# Erase stored data (T-407)

**Status of this runbook: prepared; not yet run on staging.** Only one conversation can be erased today. The rules are in [ADR-0029](../decisions/0029-erasure.md).

Every step is `OWNER`. An erasure cannot be undone. An agent never runs one on real data.

## One conversation

1. Find the organization id and the conversation id. Do not paste any question or answer into a ticket, a chat or this file.
2. In the Supabase SQL editor of the right project, as `postgres`, run the call with the two ids, the reason and your own name:

   ```sql
   select toi_control.erase_conversation_v1('<organisation id>', '<conversation id>', 'person', '<operator>');
   ```

   The reason is `person`, `tenant`, `retention` or `legal`. The operator is the one who runs this, not the person whose data it is.
3. Read the record. It holds numbers, no content:

   ```sql
   select erased_at, reason, counts from toi_control.erasures where id = '<returned id>';
   ```

4. If `savedNotesKept` is not 0, someone saved a note from an answer. It is still there. Tell the person who asked, because notes cannot be erased yet.

| Error | Meaning |
|---|---|
| `P0002` | No such conversation in this organization. Check both ids |
| `22023` | The reason or the operator is missing or wrong |
| `40P01` | An answer was being stored at that moment. Run it again |

Backups keep the erased rows until they expire.
