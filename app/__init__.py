import os

from flask import Flask, g, request, url_for
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
from sqlalchemy import event, inspect, text
from werkzeug.middleware.proxy_fix import ProxyFix

from config import config_by_name
from app.models import db, CameraSession

limiter = Limiter(key_func=get_remote_address)


def create_app(config_name=None):
    config_name = config_name or os.environ.get("FLASK_ENV", "development")
    app = Flask(__name__)
    app.config.from_object(config_by_name[config_name])

    # Make sure the folders that hold the db, photos, and voice notes actually exist
    # before anything tries to write to them.
    os.makedirs(app.config["DATA_DIR"], exist_ok=True)
    os.makedirs(app.config["PHOTOS_DIR"], exist_ok=True)
    os.makedirs(app.config["VOICE_DIR"], exist_ok=True)

    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

    db.init_app(app)
    limiter.init_app(app)

    with app.app_context():
        if db.engine.dialect.name == "sqlite":
            @event.listens_for(db.engine, "connect")
            def _set_sqlite_pragma(dbapi_connection, _connection_record):
                cursor = dbapi_connection.cursor()
                cursor.execute("PRAGMA journal_mode=WAL")
                cursor.execute("PRAGMA synchronous=NORMAL")
                cursor.execute("PRAGMA busy_timeout=5000")
                cursor.close()

        db.create_all()
        sync_schema_with_models()

    from app.routes.camera import camera_bp
    from app.routes.auth import auth_bp
    from app.routes.invitation import invitation_bp

    app.register_blueprint(camera_bp)
    app.register_blueprint(auth_bp)
    app.register_blueprint(invitation_bp)

    def static_v(filename):
        filepath = os.path.join(app.static_folder, filename)
        try:
            mtime = int(os.path.getmtime(filepath))
        except OSError:
            mtime = 0
        return url_for("static", filename=filename, v=mtime)

    app.jinja_env.globals["static_v"] = static_v

    register_camera_identity_hooks(app)

    return app


def sync_schema_with_models():
    """
    db.create_all() only creates tables that don't exist yet -- it never
    alters an existing table when a model gains a new column (e.g. when
    `COOLDOWN_SECONDS` support added CameraSession.last_photo_at). Without
    this, upgrading the code on top of a database from an older version of
    the app crashes with "no such column" on the very first request.

    This is a deliberately small, dependency-free safety net (no Alembic):
    on every startup, for every model table that already exists, add any
    column that's present on the SQLAlchemy model but missing from the
    actual database. New rows get values normally; pre-existing rows get
    NULL for the new column, which every column added so far is written to
    tolerate (e.g. last_photo_at=None just means "no shot taken yet").

    It does NOT rename/remove columns or change types -- if a future
    change needs that, reach for a real migration tool (Flask-Migrate)
    instead. Existing data is never touched, only new columns are added.
    """
    inspector = inspect(db.engine)
    for table in db.metadata.tables.values():
        if not inspector.has_table(table.name):
            continue  # brand new table -- create_all() already handled it

        existing_columns = {col["name"] for col in inspector.get_columns(table.name)}
        for column in table.columns:
            if column.name in existing_columns:
                continue
            column_type = column.type.compile(dialect=db.engine.dialect)
            with db.engine.begin() as connection:
                connection.execute(
                    text(f'ALTER TABLE "{table.name}" ADD COLUMN "{column.name}" {column_type}')
                )


def register_camera_identity_hooks(app):
    """
    Every visitor to a guest-facing page (anything outside /admin and
    /static) is anonymously identified by a long-lived cookie -- no login,
    no QR code. The first time a browser shows up without that cookie, we
    create a new CameraSession (a fresh roll of MAX_PHOTOS_PER_CAMERA shots)
    and hand the cookie back in the response.

    We still record the request IP on the session as metadata (see
    CameraSession.created_ip / last_ip) since the app is reachable from the
    WAN -- but the IP is never used to identify *which* camera a guest owns,
    only for audit/abuse visibility, since many guests can share one public
    IP behind the same router.
    """

    @app.before_request
    def load_camera_session():
        if (
            request.path.startswith("/admin")
            or request.path.startswith("/static")
            or request.path.startswith("/undangan")
        ):
            g.camera = None
            return

        cookie_name = app.config["CAMERA_COOKIE_NAME"]
        camera_id = request.cookies.get(cookie_name)
        camera = db.session.get(CameraSession, camera_id) if camera_id else None

        if camera is None:
            camera = CameraSession(
                created_ip=request.remote_addr,
                last_ip=request.remote_addr,
            )
            db.session.add(camera)
            db.session.commit()
            g.new_camera_id = camera.id
        elif camera.last_ip != request.remote_addr:
            camera.last_ip = request.remote_addr
            db.session.commit()

        g.camera = camera

    @app.after_request
    def set_camera_cookie(response):
        new_id = getattr(g, "new_camera_id", None)
        if new_id:
            response.set_cookie(
                app.config["CAMERA_COOKIE_NAME"],
                new_id,
                max_age=app.config["CAMERA_COOKIE_MAX_AGE"],
                httponly=True,
                samesite="Lax",
            )
        return response
