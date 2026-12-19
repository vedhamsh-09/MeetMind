import unittest
import uuid

from botocore.exceptions import ClientError

from backend.media import persist_transcript, storage_error_message


class StorageErrorMessageTests(unittest.TestCase):
    def client_error(self, code: str, message: str) -> ClientError:
        return ClientError(
            {"Error": {"Code": code, "Message": message}, "ResponseMetadata": {"HTTPStatusCode": 403}},
            "CreateMultipartUpload",
        )

    def test_invalid_access_key_explains_endpoint_and_redacts_provider_message(self):
        message = storage_error_message(
            self.client_error("InvalidAccessKeyId", "secret sentinel should not escape"),
            "Could not start secure storage upload",
        )
        self.assertIn("InvalidAccessKeyId", message)
        self.assertIn("S3_ENDPOINT_URL", message)
        self.assertNotIn("secret sentinel", message)

    def test_access_denied_has_actionable_guidance(self):
        message = storage_error_message(self.client_error("AccessDenied", "private detail"), "Upload")
        self.assertIn("bucket permissions", message)
        self.assertNotIn("private detail", message)

    def test_unknown_s3_error_exposes_only_exception_type(self):
        message = storage_error_message(self.client_error("Unrecognized", "private detail"), "Upload")
        self.assertIn("ClientError", message)
        self.assertNotIn("private detail", message)


class TranscriptPersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_transcript_is_saved_before_notes_generation(self):
        class RecordingConnection:
            def __init__(self):
                self.calls = []

            async def execute(self, query, *args):
                self.calls.append((query, args))

        conn = RecordingConnection()
        job_id = uuid.uuid4()
        transcript = "The team agreed to review the launch checklist next week."

        await persist_transcript(conn, job_id, transcript)

        self.assertEqual(len(conn.calls), 1)
        query, args = conn.calls[0]
        self.assertIn("transcript=$2", query)
        self.assertIn("processing_percent=85", query)
        self.assertEqual(args, (job_id, transcript))


if __name__ == "__main__":
    unittest.main()
