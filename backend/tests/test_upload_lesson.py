"""Uploaded audio + subtitle lessons (single-shot and chunked).
Run from backend/: python -m unittest discover tests"""
import unittest
from unittest import mock

from support import TMP_DIR, AppTestCase, bearer, dispose_engine  # sets up the environment first

from database import SessionLocal, Video
from routers import youtube as youtube_router
from services import qdrant_client
from services.youtube_processor import YouTubeProcessor

tearDownModule = dispose_engine

SRT = """1
00:00:00,000 --> 00:00:02,000
Hello there, this is the first sentence.

2
00:00:02,000 --> 00:00:04,500
And here comes the second one.
"""

VTT = """WEBVTT

00:00:00.000 --> 00:00:02.000
First line from WebVTT.

00:00:02.500 --> 00:00:05.000
Second line from WebVTT.
"""


class UploadLessonTest(AppTestCase):
    def setUp(self):
        super().setUp()
        self.dl_dir = TMP_DIR / "upload-dl"
        self.audio_dir = TMP_DIR / "upload-audio"
        self.dl_dir.mkdir(exist_ok=True)
        self.audio_dir.mkdir(exist_ok=True)

        processor = YouTubeProcessor(download_dir=str(self.dl_dir), audio_dir=str(self.audio_dir))
        self._replace(youtube_router, "_processor", processor)
        self._replace(youtube_router, "ingest_sentences_for_video", lambda **kw: None)
        self._replace(youtube_router, "delete_sentence_vectors_for_video", lambda video_id: None)
        self._replace(qdrant_client, "delete_sentence_vectors_for_video", lambda video_id: None)
        # Keep tests independent of system ffmpeg by letting _normalize_uploaded_audio store raw bytes.
        patcher = mock.patch("services.youtube_processor.shutil.which", return_value=None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_single_shot_upload_serves_audio_and_cleans_up_on_delete(self):
        token = self.signup()
        audio_bytes = b"fake-m4a-audio-data-" * 50
        # Include UTF-8 BOM to verify BOM stripping works for Windows SRT exports.
        srt_bytes = ("\ufeff" + SRT).encode("utf-8")

        r = self.client.post(
            "/api/youtube/upload",
            headers=bearer(token),
            data={"title": "My Uploaded Lesson", "duration": "4.5"},
            files={
                "audio": ("sample.m4a", audio_bytes, "audio/mp4"),
                "subtitles": ("sample.srt", srt_bytes, "text/plain"),
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["title"], "My Uploaded Lesson")
        self.assertEqual(body["duration"], 4.5)
        self.assertEqual(body["sentence_count"], 2)
        video_id = body["video_id"]

        # Audio streams with Range support.
        audio_resp = self.client.get(
            f"/api/youtube/videos/{video_id}/audio",
            headers={**bearer(token), "Range": "bytes=0-99"},
        )
        self.assertEqual(audio_resp.status_code, 206)
        self.assertEqual(len(audio_resp.content), 100)

        with SessionLocal() as db:
            video = db.get(Video, video_id)
            self.assertTrue(video.youtube_url.startswith("upload://"))
            saved_path = video.audio_file_path

        # Deleting the lesson deletes the stored audio file.
        del_resp = self.client.delete(f"/api/youtube/videos/{video_id}", headers=bearer(token))
        self.assertEqual(del_resp.status_code, 200)
        self.assertFalse((self.audio_dir / saved_path.split("/")[-1]).exists())

    def test_chunked_upload_assembles_audio_and_parses_vtt(self):
        token = self.signup()
        upload_id = "abcdef1234567890"
        part1 = b"chunk-one-" * 20
        part2 = b"chunk-two-" * 20

        c0 = self.client.post(
            "/api/youtube/upload/chunk",
            headers=bearer(token),
            data={"upload_id": upload_id, "chunk_index": "0"},
            files={"chunk": ("chunk0", part1, "application/octet-stream")},
        )
        self.assertEqual(c0.status_code, 200, c0.text)

        c1 = self.client.post(
            "/api/youtube/upload/chunk",
            headers=bearer(token),
            data={"upload_id": upload_id, "chunk_index": "1"},
            files={"chunk": ("chunk1", part2, "application/octet-stream")},
        )
        self.assertEqual(c1.status_code, 200, c1.text)

        done = self.client.post(
            "/api/youtube/upload/complete",
            headers=bearer(token),
            data={"upload_id": upload_id, "filename": "lecture.m4a", "title": ""},
            files={"subtitles": ("lecture.vtt", VTT.encode("utf-8"), "text/vtt")},
        )
        self.assertEqual(done.status_code, 200, done.text)
        body = done.json()
        # Blank title falls back to filename stem; blank duration falls back to last subtitle end_time.
        self.assertEqual(body["title"], "lecture")
        self.assertEqual(body["duration"], 5.0)
        self.assertEqual(body["sentence_count"], 2)

        audio_resp = self.client.get(
            f"/api/youtube/videos/{body['video_id']}/audio",
            headers=bearer(token),
        )
        self.assertEqual(audio_resp.status_code, 200)
        self.assertEqual(audio_resp.content, part1 + part2)

    def test_rejects_bad_audio_ext_and_unparseable_subtitles(self):
        token = self.signup()

        bad_ext = self.client.post(
            "/api/youtube/upload",
            headers=bearer(token),
            data={"title": "Bad"},
            files={
                "audio": ("notes.txt", b"hello", "text/plain"),
                "subtitles": ("subs.srt", SRT.encode("utf-8"), "text/plain"),
            },
        )
        self.assertEqual(bad_ext.status_code, 400)
        self.assertIn("Unsupported audio format", bad_ext.json()["detail"])

        bad_subs = self.client.post(
            "/api/youtube/upload",
            headers=bearer(token),
            data={"title": "Bad Subs"},
            files={
                "audio": ("audio.m4a", b"abc123", "audio/mp4"),
                "subtitles": ("subs.srt", b"not a valid subtitle file", "text/plain"),
            },
        )
        self.assertEqual(bad_subs.status_code, 400)
        self.assertIn("Could not parse subtitles", bad_subs.json()["detail"])

    def test_missing_audio_on_uploaded_lesson_gives_upload_message(self):
        token = self.signup()
        r = self.client.post(
            "/api/youtube/upload",
            headers=bearer(token),
            data={"title": "Will Lose Audio"},
            files={
                "audio": ("sample.m4a", b"audio-bytes", "audio/mp4"),
                "subtitles": ("sample.srt", SRT.encode("utf-8"), "text/plain"),
            },
        )
        self.assertEqual(r.status_code, 200)
        video_id = r.json()["video_id"]
        with SessionLocal() as db:
            path = db.get(Video, video_id).audio_file_path
        (self.audio_dir / path.split("/")[-1]).unlink()

        missing = self.client.get(f"/api/youtube/videos/{video_id}/audio", headers=bearer(token))
        self.assertEqual(missing.status_code, 404)
        self.assertIn("Upload the file again", missing.json()["detail"])


if __name__ == "__main__":
    unittest.main()
