-- Migration: enforce unique assignment submission per user
-- Idempotent Oracle PL/SQL migration. Run manually against the target schema.

-- Drop the redundant non-unique index before adding the unique constraint to avoid ORA-01408
DECLARE
    v_exists NUMBER := 0;
BEGIN
    SELECT COUNT(*) INTO v_exists
    FROM USER_INDEXES
    WHERE INDEX_NAME = 'IDX_SUB_ASGN_USER';
    IF v_exists > 0 THEN
        EXECUTE IMMEDIATE 'DROP INDEX IDX_SUB_ASGN_USER';
    END IF;

    SELECT COUNT(*) INTO v_exists
    FROM USER_CONSTRAINTS
    WHERE TABLE_NAME = 'ASSIGNMENT_SUBMISSION' AND CONSTRAINT_NAME = 'UK_SUB_ASGN_USER';
    IF v_exists = 0 THEN
        EXECUTE IMMEDIATE 'ALTER TABLE ASSIGNMENT_SUBMISSION ADD CONSTRAINT UK_SUB_ASGN_USER UNIQUE (ASSIGNMENT_ID, USER_ID)';
    END IF;
END;
/

COMMIT;

/*
-- ROLLBACK (run manually only if reverting this migration):
--
-- ALTER TABLE ASSIGNMENT_SUBMISSION DROP CONSTRAINT UK_SUB_ASGN_USER;
-- CREATE INDEX IDX_SUB_ASGN_USER ON ASSIGNMENT_SUBMISSION(ASSIGNMENT_ID, USER_ID);
-- COMMIT;
*/
