-- T-212 / #135: the `knowledge` bucket accepts the same types as the capture validator.
--
-- `20261121180000_knowledge_storage_and_find_session.sql` created the bucket for PDFs only. The #135
-- ruling then opened capture for images (PNG/JPEG/TIFF/HEIC) and OOXML (DOCX/XLSX) in
-- `object-validator.ts`, but the bucket was not widened, so Storage refuses those uploads before the
-- validator can read them.
--
-- Storage compares this list with the content type the uploader *declares*. It is a first filter, not
-- the type decision: `verifyCapturedObject` still types the object by its bytes. `application/zip` and
-- generic types stay out, because capture never verifies an object as one of them.
--
-- Only `allowed_mime_types` changes: the bucket stays private and keeps its 20 MB limit.
-- `upload-bucket-types.test.ts` fails if this list and the validator differ; pgTAP: `042`.

update storage.buckets
   set allowed_mime_types = array[
         'application/pdf',
         'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
         'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
         'image/png',
         'image/jpeg',
         'image/tiff',
         'image/heic'
       ]::text[]
 where id = 'knowledge';
