# Erase stored data (T-407)

**Status of this runbook: prepared; not yet run on staging.** A conversation, a document and a person can be erased today. The rules are in [ADR-0029](../decisions/0029-erasure.md).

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

4. If `savedNotesKept` is not 0, someone saved a note from an answer. It is still there. An approved note can be erased as a document, below. A note that was never approved is erased with its author.


| Error | Meaning |
|---|---|
| `P0002` | No such conversation in this organization. Check both ids |
| `22023` | The reason or the operator is missing or wrong |
| `40P01` | An answer was being stored at that moment. Run it again |

## One document: an upload, an approved note or a submitted form

1. Find the organization id and the document's id (`knowledge_sources.id`).
2. In the Supabase SQL editor of the right project, as `postgres`:

   ```sql
   select * from toi_control.erase_document_v1('<organisation id>', '<source id>', 'tenant', '<operator>');
   ```

   The text is gone now. Answers that cite the document are empty.
3. `o_files_to_delete` lists its files. Delete each one in the dashboard: Storage, bucket `knowledge`. Delete only the listed files. For a note or a form the list is empty and the answer is already `deleted`: go to step 5.
4. Run the same call again. It must answer `deleted` with an empty list. If it answers `deleting`, the list shows what is left.
5. Read `counts` of the record, as above. If `citingNotesKept` is not 0, notes that people wrote about this document are still there.

| Error | Meaning |
|---|---|
| `P0002` | No such document in this organization. Check both ids |
| `0A000` | It comes from a connector. Erase it in the connected system first, and ask the builders |
| `40P01` | Someone was using the document at that moment. Run it again |

## One person

1. Find the organization id and the person's id (`profiles.id`). Do not delete the user in the dashboard: that leaves their conversations.
2. If they are the last admin, make someone else admin first.
3. In the Supabase SQL editor of the right project, as `postgres`:

   ```sql
   select * from toi_control.erase_person_v1('<organisation id>', '<person id>', 'person', '<operator>');
   ```

4. Run the same call once more after a minute. It removes a question that was being saved during the first call.
5. If `o_sign_in_erased` is `false`, another organization still has this person as a member. Their name, address and sign-in stay until that organization erases them too.
6. Read `counts` of the record, as above. `documentsKept` is what they uploaded or wrote for the company. It stays, without their name.

| Error | Meaning |
|---|---|
| `P0002` | This person is not a member of this organization. Check both ids |
| `23514` | They are the last admin |
| `40P01` | They were using TerraOI at that moment. Run it again |

Postmark keeps its own log of the emails it sent. Check it for this address.

## Backups

Backups keep the erased rows until they expire.
