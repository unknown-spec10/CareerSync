import json
import pathlib
import sys
from pathlib import Path

import pytest

# Add parent to path for imports
p = pathlib.Path(__file__).resolve().parents[1]
if str(p) not in sys.path:
    sys.path.insert(0, str(p))

from app.resume.extractors import extract_numeric_snippets, extract_skills
from app.resume.ingest import clean_text
from app.resume.parse_service import ResumeParserService
from app.resume.validators_numeric import SimpleNumericValidator


def test_text_extraction():
    """Test basic text extraction and cleaning."""
    print("\n=== Test 1: Text Extraction and Cleaning ===")

    sample_text = "Raj Kumar\r\nCGPA: 8.75/10\n\n\nJEE Rank: 2487"
    cleaned = clean_text(sample_text)

    print(f"Original: {repr(sample_text)}")
    print(f"Cleaned: {repr(cleaned)}")

    assert "Raj Kumar" in cleaned
    assert "CGPA" in cleaned
    assert "\r" not in cleaned
    print("[OK] Text extraction and cleaning works")


def test_numeric_extraction():
    """Test numeric snippet extraction from text."""
    print("\n=== Test 2: Numeric Extraction ===")

    text = """
    CGPA: 8.75/10
    Percentage: 92.5%
    JEE Rank: 2,487
    Years: 2019-2023
    """

    snippets = extract_numeric_snippets(text)
    print(f"Extracted snippets: {json.dumps(snippets, indent=2)}")

    assert snippets.get("cgpa") == "8.75"
    assert snippets.get("percentage") == "92.5"
    assert snippets.get("jee_rank") == "2487"
    assert "2019" in snippets.get("years", [])
    assert "2023" in snippets.get("years", [])
    print("[OK] Numeric extraction works correctly")


def test_cgpa_normalization():
    """Test CGPA normalization with different formats."""
    print("\n=== Test 3: CGPA Normalization ===")

    validator = SimpleNumericValidator()

    test_cases = [
        ("8.75", 8.75),
        ("8.75/10", 8.75),
        ("87.5", 8.75),  # out of 100
        ("9.12/10", 9.12),
    ]

    for input_val, expected in test_cases:
        result = validator.normalize_cgpa(input_val)
        print(f"Input: {input_val} -> Normalized: {result['normalized']}, Flags: {result['flags']}")
        assert result["normalized"] is not None, f"{input_val} should normalize"
        assert result["normalized"] == pytest.approx(expected)

    print("[OK] CGPA normalization works correctly")


def test_skill_mapping():
    """Test skill extraction against the live rule-based taxonomy matcher."""
    print("\n=== Test 4: Skill Mapping ===")

    result = extract_skills("Python, Machine Learning, React, Java, Unknown Skill")
    skills = result["skills"]
    by_name = {skill["name"].lower(): skill for skill in skills}

    for expected in ("python", "machine learning", "react", "java"):
        assert expected in by_name, f"{expected} not recognized"
        assert by_name[expected]["match_type"] in ("exact", "fuzzy", "substring")

    unknown = by_name.get("unknown skill")
    assert unknown is not None, "unknown skill should be retained for curation"
    assert unknown["match_type"] == "unrecognized"

    print(f"Mapped skills: {[skill['name'] for skill in skills]}")
    print("[OK] Skill mapping works correctly")


def test_full_resume_parse():
    """Test full resume parsing pipeline with sample resumes."""
    print("\n=== Test 5: Full Resume Parsing ===")

    parser = ResumeParserService()
    test_dir = Path(__file__).parent

    # Test with sample resume 1
    print("\nParsing sample_resume_1.txt...")
    resume1_path = test_dir / "sample_resume_1.txt"

    # Create a temp directory structure
    import shutil
    import tempfile

    with tempfile.TemporaryDirectory() as tmpdir:
        # Copy resume to temp dir
        dest = Path(tmpdir) / "resume.txt"
        shutil.copy(resume1_path, dest)

        result = parser.run_parse(tmpdir, "test_app_001")

        print("\nParse Result for Resume 1:")
        print(f"  Applicant ID: {result['applicant_id']}")
        print(f"  Needs Review: {result['needs_review']}")
        print(f"  Flags: {result['flags']}")
        print(f"  LLM Confidence: {result['normalized'].get('llm_confidence')}")

        # Check email extraction (may be None in mock mode if not in text)
        personal = (
            result["normalized"].get("personal_info") or result["normalized"].get("personal") or {}
        )
        email = personal.get("email")
        print(f"  Email: {email}")
        # Email extraction depends on text content; mock may return None
        # assert email is not None and '@' in str(email) if email else True

        # Check skills
        skills = result["normalized"].get("skills", [])
        print(f"  Skills found: {len(skills)}")
        for skill in skills[:3]:
            print(f"    - {skill['name']}")

        # Exact contract, not just "it did not raise": opaque id, a known skill,
        # the parsed email and every section key the rule parser writes.
        assert result["applicant_id"] == "test_app_001"
        assert result["parse_status"] == "accepted"
        assert personal["email"] == "raj.kumar@example.com"
        assert any(s["name"].lower() == "python" for s in skills)
        assert {
            "personal",
            "summary",
            "education",
            "experience",
            "skills",
            "projects",
            "certifications",
            "awards",
            "languages_spoken",
            "publications",
            "jee_rank",
        } <= set(result["normalized"])

        print("[OK] Resume 1 parsed successfully")

    # Test with sample resume 2
    print("\nParsing sample_resume_2.txt...")
    resume2_path = test_dir / "sample_resume_2.txt"

    with tempfile.TemporaryDirectory() as tmpdir:
        dest = Path(tmpdir) / "resume.txt"
        shutil.copy(resume2_path, dest)

        result = parser.run_parse(tmpdir, "test_app_002")

        print("\nParse Result for Resume 2:")
        print(f"  Applicant ID: {result['applicant_id']}")
        print(f"  Needs Review: {result['needs_review']}")
        personal2 = (
            result["normalized"].get("personal_info") or result["normalized"].get("personal") or {}
        )
        print(f"  Email: {personal2.get('email')}")
        print(f"  Skills found: {len(result['normalized'].get('skills', []))}")

        assert result["applicant_id"] == "test_app_002"
        assert result["parse_status"] == "accepted"
        assert personal2["email"] == "priya.sharma@gmail.com"
        assert any(s["name"].lower() == "javascript" for s in result["normalized"]["skills"])
        assert {
            "personal",
            "summary",
            "education",
            "experience",
            "skills",
            "projects",
            "certifications",
            "awards",
            "languages_spoken",
            "publications",
            "jee_rank",
        } <= set(result["normalized"])

        print("[OK] Resume 2 parsed successfully")


def test_student_details_integration():
    """Test that student details (JEE rank, location, preferences) are handled."""
    print("\n=== Test 6: Student Details Integration ===")

    # Simulate what upload endpoint would provide
    student_details = {"jee_rank": 2487, "location": "Bangalore", "preferences": "CS, AI/ML"}

    print(f"Student details: {json.dumps(student_details, indent=2)}")

    # These would be stored in metadata.json by upload endpoint
    # Parse service should handle JEE rank from OCR or metadata

    validator = SimpleNumericValidator()
    jee_parsed = validator.parse_numeric("2487")
    assert jee_parsed == 2487

    print("[OK] Student details can be integrated correctly")


if __name__ == "__main__":
    print("=" * 60)
    print("Running Resume Parsing Tests")
    print("=" * 60)

    try:
        test_text_extraction()
        test_numeric_extraction()
        test_cgpa_normalization()
        test_skill_mapping()
        test_full_resume_parse()
        test_student_details_integration()
        test_truncate_for_llm()
        test_classify_resume_type()
        test_rule_parser_golden_bars()
        test_rule_parser_sections_split()
        test_rule_parser_shared_entry_parser()
        test_rule_parser_ingest_and_numeric()

        print("\n" + "=" * 60)
        print("[OK] ALL TESTS PASSED")
        print("=" * 60)

    except AssertionError as e:
        print(f"\n[FAIL] TEST FAILED: {e}")
        sys.exit(1)
    except Exception as e:
        print(f"\n[ERROR] ERROR: {e}")
        import traceback

        traceback.print_exc()
        sys.exit(1)


def test_truncate_for_llm():
    """Test LLM input truncation utility and strategy selection."""
    print("\n=== Test 7: Truncate for LLM ===")
    from app.utils import truncate_for_llm

    # 1. Under limits
    short_text = "Short text under limits."
    assert truncate_for_llm(short_text, "resume_max_chars") == short_text
    assert truncate_for_llm(short_text, "recommendation_max_chars") == short_text

    # 2. Resume limit with top_and_tail strategy (default configuration)
    long_resume = "A" * 5000
    res_truncated = truncate_for_llm(long_resume, "resume_max_chars")
    # Expected: length = 3000 chars + len("\n...\n") (5) = 3005
    assert len(res_truncated) == 3005
    # First 2100 chars (3000 * 0.7) + "\n...\n" + last 900 chars (3000 * 0.3)
    assert res_truncated.startswith("A" * 2100)
    assert res_truncated.endswith("A" * 900)
    assert "\n...\n" in res_truncated

    # 3. Recommendation limit with top_only strategy (default for non-resume limits)
    long_desc = "B" * 2000
    rec_truncated = truncate_for_llm(long_desc, "recommendation_max_chars")
    # Expected: length = 1500 chars (head truncation)
    assert len(rec_truncated) == 1500
    assert rec_truncated == "B" * 1500
    assert "\n...\n" not in rec_truncated

    # 4. Interview Answer limit with top_only strategy
    long_answer = "C" * 1500
    ans_truncated = truncate_for_llm(long_answer, "interview_answer_max_chars")
    # Expected: length = 1000 chars
    assert len(ans_truncated) == 1000
    assert ans_truncated == "C" * 1000

    print("[OK] Truncate for LLM works correctly")


def test_classify_resume_type():
    """Test classify_resume_type across all four threshold branches and precedence."""
    from app.resume.signals import ResumeType, classify_resume_type

    # 1. Low chars/page -> SCANNED (takes precedence over images and whitespace)
    assert classify_resume_type(avg_chars=0, has_images=False, ws_ratio=0.0) == ResumeType.SCANNED
    assert (
        classify_resume_type(avg_chars=199.9, has_images=True, ws_ratio=0.9) == ResumeType.SCANNED
    )

    # 2. Sufficient chars + embedded images -> VISUAL
    assert classify_resume_type(avg_chars=200, has_images=True, ws_ratio=0.1) == ResumeType.VISUAL
    assert classify_resume_type(avg_chars=500, has_images=True, ws_ratio=0.5) == ResumeType.VISUAL

    # 3. Sufficient chars, no images, high whitespace ratio (> 0.40) -> VISUAL
    assert classify_resume_type(avg_chars=200, has_images=False, ws_ratio=0.41) == ResumeType.VISUAL

    # 4. Sufficient chars, no images, acceptable whitespace ratio (<= 0.40) -> TEXT
    assert classify_resume_type(avg_chars=200, has_images=False, ws_ratio=0.40) == ResumeType.TEXT
    assert classify_resume_type(avg_chars=600, has_images=False, ws_ratio=0.15) == ResumeType.TEXT


def test_gcs_storage_backend():
    """Test GCSFileStorage factory instantiation and backend behavior."""
    print("\n=== Test 9: GCS Storage Backend ===")
    from unittest.mock import MagicMock, patch

    from app.config import settings

    with (
        patch.object(settings, "STORAGE_BACKEND", "gcs"),
        patch("google.cloud.storage.Client") as mock_gcs_client,
    ):
        mock_bucket = MagicMock()
        mock_gcs_client.return_value.bucket.return_value = mock_bucket

        # Reset singleton for testing
        import app.core.storage as storage_module
        from app.core.storage import GCSFileStorage, get_storage_client

        storage_module._storage_client = None

        client = get_storage_client()
        assert isinstance(client, GCSFileStorage)
        assert client.bucket_name == settings.GCS_BUCKET_NAME

        # Reset singleton after test
        storage_module._storage_client = None

    print("[OK] GCS storage backend test passed")


# ── Rule-based parser coverage (deterministic, no LLMs) ──


def _skill(name, confidence=1.0, match_type="exact", canonical_id=None):
    return {
        "name": name,
        "canonical_id": canonical_id,
        "match_confidence": confidence,
        "match_type": match_type,
    }


def test_rule_parser_golden_bars():
    """Golden-set bars: every section, confidence and flag is pinned for both samples.

    Provenance carries timing/version data and is deliberately excluded; every
    other field of the deterministic parse is compared exactly.
    """
    print("\n=== Test 10: Rule Parser Golden Bars ===")
    import shutil
    import tempfile

    from app.resume.rule_parser import RuleBasedParserService

    expectations = {
        "sample_resume_1.txt": {
            "normalized": {
                "personal": {
                    "name": "Raj Kumar",
                    "email": "raj.kumar@example.com",
                    "phone": "+91-9876543210",
                    "location": "Bangalore, Karnataka",
                    "linkedin_url": None,
                    "github_url": None,
                    "portfolio_url": None,
                },
                "summary": "",
                "education": [
                    {
                        "institution": "Indian Institute of Technology, Delhi",
                        "degree": "B.Tech in Computer Science Engineering",
                        "field": "Computer Science Engineering",
                        "start_year": "2019",
                        "end_year": "2023",
                        "grade": 8.75,
                        "grade_scale": 10.0,
                        "grade_type": "cgpa",
                        "board_university": "Indian Institute of Technology, Delhi",
                        "coursework": [],
                    },
                    {
                        "institution": "Central Board of Secondary Education",
                        "degree": "Class XII",
                        "field": None,
                        "start_year": None,
                        "end_year": "2019",
                        "grade": 9.25,
                        "grade_scale": 100.0,
                        "grade_type": "percentage",
                        "board_university": "Central Board of Secondary Education",
                        "coursework": [],
                    },
                ],
                "experience": [],
                "skills": [
                    _skill("python", canonical_id="skill_001"),
                    _skill("java", canonical_id="skill_002"),
                    _skill("machine learning", canonical_id="skill_006"),
                    _skill("data analysis", canonical_id="skill_012"),
                    _skill("deep learning", canonical_id="skill_007"),
                    _skill("sql", canonical_id="skill_008"),
                    _skill("react", canonical_id="skill_004"),
                ],
                "projects": [
                    {
                        "name": "ML-Based Recommendation System",
                        "description": (
                            "Built a collaborative filtering recommendation engine "
                            "using Python and TensorFlow Achieved 87% accuracy on test dataset"
                        ),
                        "tech_stack": ["python", "tensorflow"],
                        "url": None,
                        "role": None,
                        "start_date": None,
                        "end_date": None,
                    },
                    {
                        "name": "Stock Price Predictor",
                        "description": (
                            "Developed LSTM model for stock price prediction "
                            "Technologies: Python, Keras, Pandas"
                        ),
                        "tech_stack": ["pandas", "python"],
                        "url": None,
                        "role": None,
                        "start_date": None,
                        "end_date": None,
                    },
                ],
                "certifications": [],
                "awards": [
                    {
                        "title": "Won 1st prize in National Hackathon 2022",
                        "issuer": None,
                        "year": "2022",
                    }
                ],
                "languages_spoken": [],
                "publications": [
                    {
                        "title": "Published research paper in ICML 2023",
                        "venue": None,
                        "year": "2023",
                    }
                ],
                "volunteer": [],
                "jee_rank": "2487",
            },
            "per_section_confidence": {
                "contact": 1.0,
                "education": 0.9,
                "experience": 0.8,
                "skills": 0.875,
                "projects": 1.0,
                "extras": 0.85,
                "overall": 0.8825,
            },
            "overall_confidence": 0.8825,
        },
        "sample_resume_2.txt": {
            "normalized": {
                "personal": {
                    "name": "Priya Sharma",
                    "email": "priya.sharma@gmail.com",
                    "phone": "+91-8765432109",
                    "location": "Mumbai, Maharashtra",
                    "linkedin_url": None,
                    "github_url": None,
                    "portfolio_url": None,
                },
                "summary": ("Computer Science graduate seeking placement in top tech companies"),
                "education": [
                    {
                        "institution": "University of Mumbai",
                        "degree": "B.E. in Information Technology",
                        "field": "Information Technology",
                        "start_year": "2020",
                        "end_year": "2024",
                        "grade": 9.12,
                        "grade_scale": 10.0,
                        "grade_type": "cgpa",
                        "board_university": "University of Mumbai",
                        "coursework": [],
                    },
                    {
                        "institution": "Maharashtra State Board",
                        "degree": "HSC",
                        "field": None,
                        "start_year": None,
                        "end_year": "2020",
                        "grade": 8.8,
                        "grade_scale": 100.0,
                        "grade_type": "percentage",
                        "board_university": "Maharashtra State Board",
                        "coursework": [],
                    },
                ],
                "experience": [
                    {
                        "company": "TCS",
                        "title": "Software Development Intern",
                        "employment_type": "internship",
                        "start_date": None,
                        "end_date": "2023",
                        "location": None,
                        "responsibilities": [
                            "Worked on microservices architecture",
                            "Used Spring Boot and MySQL",
                        ],
                    }
                ],
                "skills": [
                    _skill("python", canonical_id="skill_001"),
                    _skill("c++", canonical_id="skill_013"),
                    _skill("javascript", canonical_id="skill_003"),
                    _skill("html", canonical_id="skill_097"),
                    _skill("css", canonical_id="skill_098"),
                    _skill("node.js", canonical_id="skill_005"),
                    _skill("sql", 0.95, "substring", canonical_id="skill_008"),
                    _skill("mongodb", canonical_id="skill_014"),
                    _skill("git", canonical_id="skill_011"),
                    _skill("docker", canonical_id="skill_009"),
                ],
                "projects": [],
                "certifications": [
                    {
                        "name": "AWS Certified Cloud Practitioner",
                        "issuer": None,
                        "issue_date": None,
                        "expiry_date": None,
                        "credential_id": None,
                        "url": None,
                    },
                    {
                        "name": "Google Data Analytics Professional Certificate",
                        "issuer": None,
                        "issue_date": None,
                        "expiry_date": None,
                        "credential_id": None,
                        "url": None,
                    },
                ],
                "awards": [],
                "languages_spoken": [],
                "publications": [],
                "volunteer": [],
                "jee_rank": "5432",
            },
            "per_section_confidence": {
                "contact": 1.0,
                "education": 0.9,
                "experience": 0.8,
                "skills": 1.0,
                "projects": 0.8,
                "extras": 0.85,
                "overall": 0.8975,
            },
            "overall_confidence": 0.8975,
        },
    }

    from unittest.mock import patch

    from app.config import settings

    taxonomy_path = str(
        Path(__file__).resolve().parents[1] / "app" / "resume" / "skill_taxonomy.json"
    )
    parser = RuleBasedParserService()
    test_dir = Path(__file__).parent
    with patch.object(settings, "SKILL_TAXONOMY_PATH", taxonomy_path):
        for fname, want in expectations.items():
            with tempfile.TemporaryDirectory() as tmpdir:
                shutil.copy(test_dir / fname, Path(tmpdir) / "resume.txt")
                result = parser.run_parse(tmpdir, "golden_test")

            assert result["parse_status"] == "accepted", fname
            assert result["needs_review"] is False, fname
            assert result["flags"] == [], fname
            assert result["unrecognized_skills"] == [], fname
            assert result["per_section_confidence"] == want["per_section_confidence"], fname
            assert result["overall_confidence"] == want["overall_confidence"], fname
            assert result["normalized"] == want["normalized"], fname
            print(f"  {fname}: normalized/confidence/flags pinned exactly")

    print("[OK] Golden bars hold on every sample")


def test_rule_parser_sections_split():
    """Segmenter splits every sample into the right non-empty sections."""
    print("\n=== Test 11: Rule Parser Section Splits ===")
    from app.resume.segmenter import split_sections

    test_dir = Path(__file__).parent
    text1 = (test_dir / "sample_resume_1.txt").read_text(encoding="utf-8")
    secs1 = split_sections(text1)
    for section in ("contact", "education", "skills", "projects", "extras"):
        assert secs1[section].strip(), f"sample1 section '{section}' empty"
    assert not secs1["experience"].strip()
    assert "Raj Kumar" in secs1["contact"]

    text2 = (test_dir / "sample_resume_2.txt").read_text(encoding="utf-8")
    secs2 = split_sections(text2)
    for section in ("contact", "education", "experience", "skills", "certifications", "extras"):
        assert secs2[section].strip(), f"sample2 section '{section}' empty"
    assert not secs2["projects"].strip()
    assert "TCS" in secs2["experience"]

    print("[OK] Sections split correctly on every sample")


def test_rule_parser_shared_entry_parser():
    """One entry-parser serves education, experience, and projects."""
    print("\n=== Test 12: Shared Entry Parser ===")
    from app.resume import extractors as E
    from app.resume.segmenter import split_sections

    test_dir = Path(__file__).parent
    secs = split_sections((test_dir / "sample_resume_2.txt").read_text(encoding="utf-8"))

    edu = E.extract_education(secs["education"])["education"]
    assert len(edu) == 2
    assert edu[0]["institution"] == "University of Mumbai"
    assert edu[0]["grade"] == 9.12
    assert edu[0]["end_year"] == "2024"

    exp = E.extract_experience(secs["experience"])["experience"]
    assert len(exp) == 1
    assert exp[0]["company"] == "TCS"
    assert exp[0]["employment_type"] == "internship"
    assert len(exp[0]["responsibilities"]) == 2

    secs1 = split_sections((test_dir / "sample_resume_1.txt").read_text(encoding="utf-8"))
    proj = E.extract_projects(secs1["projects"])["projects"]
    assert len(proj) == 2
    assert proj[0]["name"] == "ML-Based Recommendation System"
    assert "python" in proj[0]["tech_stack"]

    print("[OK] Shared entry parser covers education, experience, projects")


def test_extract_summary_and_extras_emit_the_summary_key():
    """The ATS completeness check reads normalized['summary']; the parser must write it."""
    from app.resume.extractors import extract_extras, extract_summary

    text = (
        "Jane Doe\njane@example.com\n\nPROFILE\n"
        "Senior engineer with a decade of platform work\n\nSKILLS\nPython, SQL\n"
    )
    assert extract_summary(text) == "Senior engineer with a decade of platform work"
    assert extract_extras("", "")["summary"] == ""
    assert (
        extract_extras("", "", "Senior engineer with a decade of platform work")["summary"]
        == "Senior engineer with a decade of platform work"
    )
    # The segmenter still folds PROFILE into its extras bucket: direct callers
    # get the prose too, rather than silently losing the section.
    assert (
        extract_extras("", "Senior engineer with a decade of platform work")["summary"]
        == "Senior engineer with a decade of platform work"
    )


def test_rule_parser_writes_summary_into_normalized(tmp_path):
    from app.resume.rule_parser import RuleBasedParserService

    (tmp_path / "resume.txt").write_text(
        "Jane Doe\njane@example.com\n\nPROFILE\n"
        "Senior engineer focused on reliable systems\n\n"
        "EDUCATION\nB.Tech, University, 2020\n\nSKILLS\nPython, SQL\n",
        encoding="utf-8",
    )
    result = RuleBasedParserService().run_parse(str(tmp_path), "app_summary")
    assert result["normalized"]["summary"] == ("Senior engineer focused on reliable systems")


def test_ingest_refuses_docx_declarations_before_parsing(tmp_path):
    """Entity declarations must be rejected in ingest.py before XML parsing."""
    import zipfile

    from app.resume.ingest import ingest_resume, reject_unsafe_docx_xml

    path = tmp_path / "entity.docx"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(
            "word/document.xml",
            b'<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x "ENTITY_EXPANDED">]>'
            b'<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>&x;</w:t>'
            b"</w:r></w:p></w:body></w:document>",
        )
    result = ingest_resume(str(path))
    assert result.raw_text == ""
    assert "ENTITY_EXPANDED" not in result.raw_text
    assert any(flag.startswith("docx_error:") for flag in result.flags)

    with pytest.raises(ValueError):
        reject_unsafe_docx_xml(b"<!DOCTYPE foo>")
    with pytest.raises(ValueError):
        reject_unsafe_docx_xml(b"<!ENTITY x SYSTEM 'file:///etc/passwd'>")


def test_rule_parser_ingest_and_numeric():
    """Ingest detection signals + extended numeric snippets on real files."""
    print("\n=== Test 13: Ingest Signals and Numeric Snippets ===")
    from app.resume.extractors import extract_numeric_snippets_ext
    from app.resume.ingest import ingest_resume
    from app.resume.signals import ResumeType

    test_dir = Path(__file__).parent
    ingested = ingest_resume(str(test_dir / "sample_resume_1.txt"))
    assert ingested.resume_type == ResumeType.TEXT
    assert "Raj Kumar" in ingested.raw_text

    text = (test_dir / "sample_resume_1.txt").read_text(encoding="utf-8")
    snippets = extract_numeric_snippets_ext(text)
    assert snippets["cgpa"] == "8.75"
    assert snippets["percentage"] == "92.5"
    assert snippets["jee_rank"] == "2487"

    text2 = (test_dir / "sample_resume_2.txt").read_text(encoding="utf-8")
    snippets2 = extract_numeric_snippets_ext(text2)
    assert snippets2["cgpa"] == "9.12"
    assert snippets2["jee_rank"] == "5432"

    print("[OK] Ingest signals and numeric snippets work")


def test_extract_skills_uses_cached_taxonomy_without_disk_reads():
    """After warmup, repeated extract_skills calls must not re-open or re-parse taxonomy JSON."""
    import builtins
    import json as json_mod
    from unittest.mock import patch

    # Warm up the taxonomy cache for the current SKILL_TAXONOMY_PATH.
    warmup = extract_skills("Python, SQL, UnknownToken123")
    by_name = {s["name"].lower(): s for s in warmup["skills"]}
    assert by_name["python"]["canonical_id"] == "skill_001"
    assert by_name["sql"]["canonical_id"] == "skill_008"

    with (
        patch.object(builtins, "open", side_effect=AssertionError("unexpected disk read")),
        patch.object(json_mod, "load", side_effect=AssertionError("unexpected json.load")),
    ):
        res_section = extract_skills("Python: built APIs\nFastAPI, Docker, UnrecognizedTool")
        res_fallback = extract_skills(
            "",
            fallback_text="Worked extensively with Python, SQL, and Docker in production.",
        )

    section_names = {s["name"].lower(): s for s in res_section["skills"]}
    assert section_names["python"]["canonical_id"] == "skill_001"
    assert section_names["fastapi"]["canonical_id"] == "skill_047"
    assert section_names["docker"]["canonical_id"] == "skill_009"
    assert section_names["unrecognizedtool"]["match_type"] == "unrecognized"
    assert section_names["unrecognizedtool"]["canonical_id"] is None

    fallback_names = {s["name"].lower(): s for s in res_fallback["skills"]}
    assert {"python", "sql", "docker"}.issubset(fallback_names.keys())
    assert fallback_names["python"]["canonical_id"] == "skill_001"


def test_extract_skills_fallback_overlapping_and_short_skills_parity():
    """Fallback mode preserves overlapping skill matches and exact <3 vs >=3 boundary rules."""
    from app.resume.extractors import _skill_in_text

    fallback_text = (
        "Managed Amazon RDS databases, ran Alembic migrations, wrote SQL queries, "
        "and maintained C++ services."
    )
    result = extract_skills("", fallback_text=fallback_text)
    skills = result["skills"]
    names = [s["name"].lower() for s in skills]

    # Overlapping taxonomy entries must all be preserved (not collapsed by a single alternation).
    assert "amazon rds" in names
    assert "rds" in names
    assert "alembic migrations" in names
    assert "alembic" in names
    assert "sql" in names
    # 'c++' has length 3, so word-boundary regex \bc\+\+\b does not match 'C++ ' in fallback mode.
    assert "c++" not in names

    by_name = {s["name"].lower(): s for s in skills}
    assert by_name["amazon rds"]["canonical_id"] == "skill_110"
    assert by_name["rds"]["canonical_id"] == "skill_110"
    assert by_name["alembic migrations"]["canonical_id"] == "skill_108"
    assert by_name["alembic"]["canonical_id"] == "skill_108"
    assert by_name["sql"]["canonical_id"] == "skill_008"
    assert all(s["match_type"] == "exact" and s["match_confidence"] == 1.0 for s in skills)

    # Direct skills section still matches 'C++' exactly via display_map lookup.
    direct = extract_skills("C++, SQL")
    direct_by_name = {s["name"].lower(): s for s in direct["skills"]}
    assert direct_by_name["c++"]["canonical_id"] == "skill_013"
    assert direct_by_name["c++"]["match_type"] == "exact"
    assert direct_by_name["sql"]["canonical_id"] == "skill_008"

    # Short (< 3 chars) skills outside the taxonomy fall back to dynamic compilation cleanly.
    assert _skill_in_text("go", "Built services in Go and Python") is True
    assert _skill_in_text("go", "Built services in golang") is False
    assert _skill_in_text("c", "C") is True


def test_extract_skills_respects_patched_taxonomy_path_and_missing_fallback(tmp_path):
    """Cache is keyed by resolved SKILL_TAXONOMY_PATH; missing files use 5-skill fallback."""
    from unittest.mock import patch

    from app.config import settings

    custom_path = tmp_path / "custom_taxonomy.json"
    custom_path.write_text(
        json.dumps({"Rust": "custom_001", "Go": "custom_002"}),
        encoding="utf-8",
    )

    with patch.object(settings, "SKILL_TAXONOMY_PATH", str(custom_path)):
        res = extract_skills("Rust, Go")
        by_name = {s["name"].lower(): s for s in res["skills"]}
        assert by_name["rust"]["canonical_id"] == "custom_001"
        assert by_name["go"]["canonical_id"] == "custom_002"

        fallback = extract_skills("", fallback_text="Experience with Go and Rust.")
        fb_names = {s["name"].lower() for s in fallback["skills"]}
        assert fb_names == {"rust", "go"}

    missing_path = tmp_path / "does_not_exist.json"
    with (
        patch.object(settings, "SKILL_TAXONOMY_PATH", str(missing_path)),
        patch.object(Path, "exists", return_value=False),
    ):
        res_missing = extract_skills("Python, C++")
        by_name = {s["name"].lower(): s for s in res_missing["skills"]}
        assert by_name["python"]["match_type"] == "exact"
        assert by_name["python"]["canonical_id"] is None
        assert by_name["c++"]["match_type"] == "exact"
        assert by_name["c++"]["canonical_id"] is None
