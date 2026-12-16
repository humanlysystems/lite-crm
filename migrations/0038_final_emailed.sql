-- Completion records which route rows got the signed PDF (audit action document.final_emailed). Documents completed
-- before that record existed get one here, listing every signer and Copy of the round that completed, as the page
-- showed them before. From now on a completed document with no record shows no "emailed" line: its sending is still
-- under way, or its record failed to write.
INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
SELECT 'final-emailed-' || d.id, COALESCE(d.completed_at, d.updated_at), NULL, 'document.final_emailed', 'document', d.id,
       json_object('rowIds', (SELECT json_group_array(r.id) FROM route_recipients r
                               WHERE r.subject_type = 'document' AND r.subject_id = d.id AND r.role IN ('sign', 'copy') AND r.email != ''
                                 AND r.created_at >= COALESCE(d.sent_at, '')))
  FROM documents d
 WHERE d.status = 'completed' AND d.final_sha256 IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'document.final_emailed' AND a.object_type = 'document' AND a.object_id = d.id);
