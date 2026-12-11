"""
Everything to do with photo *files* on disk lives here, kept separate from
the routes so app/routes/camera.py just orchestrates (validate -> save ->
update DB) without worrying about filesystem/image details.

Each camera (anonymous "roll") gets its own folder:

    data/photos/<camera_id>/shot_01.jpg
    data/photos/<camera_id>/shot_02.jpg
    ...

Quality philosophy: keep the camera's original bytes whenever possible.
A real re-encode (even at high quality) throws away some detail and costs
CPU time on a Pi Zero 2W serving ~70 guests, so the default path is a true
byte-level pass-through -- the only edit made is stripping GPS data out of
the EXIF block directly (via piexif), which never touches the compressed
pixel data at all. Re-encoding only happens for the rare non-JPEG input
(e.g. a PNG snapshot from the live in-browser viewfoder).
"""

import io
import os
import shutil
import tempfile
import zipfile

import piexif
from PIL import Image, ImageOps, UnidentifiedImageError
from werkzeug.utils import secure_filename


def allowed_file(filename, allowed_extensions):
    return (
        "." in filename
        and filename.rsplit(".", 1)[1].lower() in allowed_extensions
    )


def get_roll_dir(photos_dir, camera_id, create=True):
    roll_dir = os.path.join(photos_dir, secure_filename(camera_id))
    if create:
        os.makedirs(roll_dir, exist_ok=True)
    return roll_dir


def _strip_gps_lossless(raw_bytes):
    """
    Remove GPS tags from a JPEG's EXIF block by editing the metadata
    segment directly -- the compressed image data is never touched, so
    this is 100% lossless. Falls back to returning the original bytes
    untouched if there's no GPS data (the common case) or no EXIF at all.
    """
    exif_dict = piexif.load(raw_bytes)
    if not exif_dict.get("GPS"):
        return raw_bytes

    exif_dict["GPS"] = {}
    new_exif_bytes = piexif.dump(exif_dict)
    out = io.BytesIO()
    piexif.insert(new_exif_bytes, raw_bytes, out)
    return out.getvalue()


def save_photo(file_storage, photos_dir, camera_id, shot_number, max_dimension, jpeg_quality):
    """
    Save an uploaded photo for `camera_id` as the next sequential shot.
    Returns the filename that was written, or raises ValueError on a
    file that isn't a readable image.
    """
    roll_dir = get_roll_dir(photos_dir, camera_id)
    filename = f"shot_{shot_number:02d}.jpg"
    destination = os.path.join(roll_dir, filename)

    raw_bytes = file_storage.read()
    if not raw_bytes:
        raise ValueError("No photo data was received.")

    try:
        with Image.open(io.BytesIO(raw_bytes)) as probe:
            probe.verify()
            image_format = probe.format
    except (UnidentifiedImageError, OSError, ValueError):
        raise ValueError("That file doesn't look like a photo.")

    if image_format == "JPEG":
        try:
            cleaned_bytes = _strip_gps_lossless(raw_bytes)
            with open(destination, "wb") as f:
                f.write(cleaned_bytes)
            return filename
        except Exception:
            # Whatever went wrong with the lossless path, don't risk
            # writing a file that might still contain GPS data -- fall
            # through to the safe re-encode below instead, which is
            # guaranteed to strip all metadata.
            pass

    # Fallback: decode + re-encode. Only reached for non-JPEG input (e.g.
    # a PNG from the live-viewfinder snapshot) or if the lossless path
    # above failed for some reason. Browsers honor EXIF orientation when
    # *displaying* an <img>, but we're dropping EXIF entirely here, so we
    # bake the correct orientation into the pixels first.
    image = Image.open(io.BytesIO(raw_bytes))
    image = ImageOps.exif_transpose(image)
    if image.mode not in ("RGB", "L"):
        image = image.convert("RGB")
    if max(image.size) > max_dimension:
        image.thumbnail((max_dimension, max_dimension), Image.LANCZOS)
    image.save(destination, format="JPEG", quality=jpeg_quality)

    return filename


def list_rolls(photos_dir):
    """Return camera_ids that have a folder on disk (used by the admin view
    as a cross-check alongside the database)."""
    if not os.path.isdir(photos_dir):
        return []
    return sorted(
        name for name in os.listdir(photos_dir)
        if os.path.isdir(os.path.join(photos_dir, name))
    )


def list_photos(photos_dir, camera_id):
    roll_dir = get_roll_dir(photos_dir, camera_id, create=False)
    if not os.path.isdir(roll_dir):
        return []
    return sorted(
        name for name in os.listdir(roll_dir)
        if os.path.isfile(os.path.join(roll_dir, name))
    )


def photo_path(photos_dir, camera_id, filename):
    return os.path.join(get_roll_dir(photos_dir, camera_id, create=False), secure_filename(filename))


def delete_photo(photos_dir, camera_id, filename):
    path = photo_path(photos_dir, camera_id, filename)
    if os.path.isfile(path):
        os.remove(path)
        return True
    return False


def delete_roll(photos_dir, camera_id):
    roll_dir = get_roll_dir(photos_dir, camera_id, create=False)
    if os.path.isdir(roll_dir):
        shutil.rmtree(roll_dir)
        return True
    return False


def build_roll_zip(photos_dir, camera_id):
    """Disk-backed zip of one roll's photos, for the admin 'download roll' button."""
    roll_dir = get_roll_dir(photos_dir, camera_id, create=False)
    tmp = tempfile.NamedTemporaryFile(suffix=".zip")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED) as zf:
        if os.path.isdir(roll_dir):
            for name in sorted(os.listdir(roll_dir)):
                path = os.path.join(roll_dir, name)
                if os.path.isfile(path):
                    zf.write(path, arcname=name)
    tmp.seek(0)
    return tmp


def build_all_rolls_zip(photos_dir, rolls=None, voice_dir=None):
    """
    Disk-backed zip of every roll so large wedding archives never exhaust RAM.
    When `rolls` (CameraSession list) is passed, folders are named after each
    guest and include their wishes text and voice note if present.
    """
    tmp = tempfile.NamedTemporaryFile(suffix=".zip")
    roll_map = {r.id: r for r in rolls} if rolls else {}

    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED) as zf:
        for camera_id in list_rolls(photos_dir):
            roll_dir = get_roll_dir(photos_dir, camera_id, create=False)
            session_obj = roll_map.get(camera_id)
            if session_obj and session_obj.guest_name:
                safe_name = secure_filename(session_obj.guest_name) or "Tamu"
                folder_name = f"{safe_name}_{camera_id[:6]}"
            else:
                folder_name = camera_id

            for name in sorted(os.listdir(roll_dir)):
                path = os.path.join(roll_dir, name)
                if os.path.isfile(path):
                    zf.write(path, arcname=f"{folder_name}/{name}")

            if session_obj and (session_obj.guest_name or session_obj.guest_message):
                note_lines = [
                    f"Nama: {session_obj.guest_name or '-'}",
                    f"Ucapan: {session_obj.guest_message or '-'}",
                ]
                zf.writestr(f"{folder_name}/ucapan.txt", "\n".join(note_lines).encode("utf-8"))

            if session_obj and session_obj.voice_file and voice_dir:
                voice_path = os.path.join(voice_dir, secure_filename(session_obj.voice_file))
                if os.path.isfile(voice_path):
                    zf.write(voice_path, arcname=f"{folder_name}/{session_obj.voice_file}")

    tmp.seek(0)
    return tmp
