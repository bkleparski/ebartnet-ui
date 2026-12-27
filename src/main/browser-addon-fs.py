"""Read extension packages without reopening an untrusted parent by pathname."""

import base64
import ctypes
import errno
import hashlib
import json
import os
import stat
import sys
import unicodedata
from contextlib import contextmanager
from functools import lru_cache

MANIFEST_LIMIT = 128 * 1024
MAX_BYTES = 128 * 1024 * 1024
MAX_ENTRIES = 12_000


class InvalidPackage(Exception):
    pass


# Darwin SDK sys/acl.h: write data, delete, append, delete child, write
# attributes, write extended attributes, write security, and change owner.
DARWIN_MUTATION = sum(1 << bit for bit in (2, 4, 5, 6, 8, 10, 12, 13))
ACL_FAILURE = 'Nie można potwierdzić praw ACL magazynu dodatków.'


@lru_cache(maxsize=1)
def darwin_acl():
    lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
    pointer = ctypes.c_void_p
    out_pointer = ctypes.POINTER(pointer)
    signatures = {
        'acl_get_fd_np': ([ctypes.c_int, ctypes.c_int], pointer),
        'acl_get_entry': ([pointer, ctypes.c_int, out_pointer], ctypes.c_int),
        'acl_get_tag_type': ([pointer, ctypes.POINTER(ctypes.c_int)], ctypes.c_int),
        'acl_get_permset_mask_np': ([pointer, ctypes.POINTER(ctypes.c_uint64)], ctypes.c_int),
        'acl_get_qualifier': ([pointer], pointer),
        'acl_free': ([pointer], ctypes.c_int),
        'mbr_uid_to_uuid': ([ctypes.c_uint, pointer], ctypes.c_int)
    }
    for name, (arguments, result) in signatures.items():
        function = getattr(lib, name)
        function.argtypes = arguments
        function.restype = result
    trusted = set()
    for uid in (0, os.getuid()):
        identity = ctypes.create_string_buffer(16)
        if lib.mbr_uid_to_uuid(uid, identity) != 0:
            raise InvalidPackage(ACL_FAILURE)
        trusted.add(identity.raw)
    return lib, trusted


def check_darwin_acl(fd):
    lib, trusted = darwin_acl()
    ctypes.set_errno(0)
    acl = lib.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
    if not acl:
        if ctypes.get_errno() == errno.ENOENT:
            return  # macOS returns ENOENT on a valid fd without an extended ACL.
        raise InvalidPackage(ACL_FAILURE)
    try:
        # Use the known last entry. EINVAL from the iterator is ambiguous.
        last = ctypes.c_void_p()
        if lib.acl_get_entry(acl, -2, ctypes.byref(last)) != 0 or not last.value:  # ACL_LAST_ENTRY
            raise InvalidPackage(ACL_FAILURE)
        entry = ctypes.c_void_p()
        index = 0  # ACL_FIRST_ENTRY
        while lib.acl_get_entry(acl, index, ctypes.byref(entry)) == 0:
            tag, mask = ctypes.c_int(), ctypes.c_uint64()
            if (not entry.value or lib.acl_get_tag_type(entry, ctypes.byref(tag)) != 0
                    or tag.value not in (1, 2) or lib.acl_get_permset_mask_np(entry, ctypes.byref(mask)) != 0):
                raise InvalidPackage(ACL_FAILURE)
            if tag.value == 1 and mask.value & DARWIN_MUTATION:  # ACL_EXTENDED_ALLOW
                qualifier = lib.acl_get_qualifier(entry)
                if not qualifier:
                    raise InvalidPackage(ACL_FAILURE)
                try:
                    if ctypes.string_at(qualifier, 16) not in trusted:
                        raise InvalidPackage('ACL pozwala innemu użytkownikowi zmienić magazyn dodatków.')
                finally:
                    lib.acl_free(qualifier)
            if entry.value == last.value:
                return
            index = -1  # ACL_NEXT_ENTRY
        raise InvalidPackage(ACL_FAILURE)
    finally:
        lib.acl_free(acl)


def check_managed_ancestor(fd):
    info = os.fstat(fd)
    mode = stat.S_IMODE(info.st_mode)
    if info.st_uid not in (0, os.getuid()) or (mode & 0o022 and not mode & stat.S_ISVTX):
        raise InvalidPackage('Katalog nadrzędny pozwala innemu użytkownikowi podmienić magazyn dodatków.')
    # An owner-checked child in a trusted sticky directory cannot be replaced
    # by an unrelated account through the directory's POSIX write bits.
    if sys.platform == 'darwin':
        check_darwin_acl(fd)


@contextmanager
def opened(name, flags, parent=None, mode=0o600):
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_CLOEXEC, mode, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def absolute_directory(location, private_from=None, managed=False):
    if not os.path.isabs(location) or os.path.normpath(location) != location or location == '/':
        raise InvalidPackage('Nieprawidłowy katalog dodatku.')
    # macOS has fixed system aliases for these top-level directories. Do not
    # resolve links in the user-selected part of the path.
    if sys.platform == 'darwin' and (location == '/var' or location.startswith('/var/')):
        location = '/private' + location
    if sys.platform == 'darwin' and (location == '/tmp' or location.startswith('/tmp/')):
        location = '/private' + location
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        protect_ancestors = managed or private_from is not None
        if protect_ancestors:
            check_managed_ancestor(fd)
        components = location.split('/')[1:]
        for index, component in enumerate(components):
            next_fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
            os.close(fd)
            fd = next_fd
            if private_from is not None and len(components) - index <= private_from:
                check_private(fd)
            elif protect_ancestors:
                check_managed_ancestor(fd)
        yield fd
    finally:
        os.close(fd)


def check_private(fd):
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise InvalidPackage('Magazyn dodatków musi należeć do użytkownika i mieć prywatne uprawnienia.')
    if sys.platform == 'darwin':
        check_darwin_acl(fd)


@contextmanager
def private_child(parent, name):
    try:
        os.mkdir(name, mode=0o700, dir_fd=parent)
    except FileExistsError:
        pass
    with opened(name, os.O_RDONLY | os.O_DIRECTORY, parent) as fd:
        check_private(fd)
        yield fd


def init_private(location, profile):
    if not (len(profile) == 32 and all(char in '0123456789abcdef' for char in profile)):
        raise InvalidPackage('Nieprawidłowy profil przeglądarki.')
    with absolute_directory(location, managed=True) as base:
        info = os.fstat(base)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022:
            raise InvalidPackage('Katalog aplikacji nie jest prywatny.')
        with private_child(base, 'browser-addons') as addons:
            with private_child(addons, profile):
                pass


def read_file(parent, name, maximum, private_source=False):
    with opened(name, os.O_RDONLY | os.O_NONBLOCK, parent) as fd:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > maximum:
            raise InvalidPackage('Pakiet zawiera niedozwolony lub zbyt duży plik.')
        if private_source:
            check_private(fd)
        with os.fdopen(fd, 'rb', closefd=False) as handle:
            data = handle.read(info.st_size + 1)
        if len(data) != info.st_size:
            raise InvalidPackage('Plik dodatku zmienił się w trakcie odczytu.')
        return data


def scan(source, target, private_source=False):
    if private_source:
        check_private(source)
    raw_manifest = read_file(source, 'manifest.json', MANIFEST_LIMIT, private_source)
    document = json.loads(raw_manifest.decode('utf-8-sig'))
    if not isinstance(document, dict) or document.get('manifest_version') != 3:
        raise InvalidPackage('Wymagany jest manifest rozpakowanego dodatku Manifest V3.')
    action = document.get('action')
    popup = action.get('default_popup') if isinstance(action, dict) else None
    files, digest = set(), hashlib.sha256()
    total = entries = 0

    def visit(parent, destination, relative, depth):
        nonlocal entries, total
        if depth > 32:
            raise InvalidPackage('Zbyt wiele poziomów katalogów w dodatku.')
        with os.scandir(parent) as listing:
            names = []
            for item in listing:
                entries += 1
                if entries > MAX_ENTRIES:
                    raise InvalidPackage('Pakiet zawiera zbyt wiele plików.')
                names.append(item.name)
        for name in sorted(names):
            current = relative + name
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if name == '.DS_Store' and destination is not None and stat.S_ISREG(info.st_mode):
                continue
            if name.startswith('.') or '\\' in name or any(unicodedata.category(char) in ('Cc', 'Cf', 'Cs') for char in name):
                raise InvalidPackage('Pakiet zawiera niedozwoloną nazwę pliku.')
            if stat.S_ISDIR(info.st_mode):
                digest.update(b'D' + os.fsencode(current) + b'\0')
                with opened(name, os.O_RDONLY | os.O_DIRECTORY, parent) as child:
                    if private_source:
                        check_private(child)
                    if destination is None:
                        visit(child, None, current + '/', depth + 1)
                    else:
                        os.mkdir(name, mode=0o700, dir_fd=destination)
                        with opened(name, os.O_RDONLY | os.O_DIRECTORY, destination) as copy:
                            visit(child, copy, current + '/', depth + 1)
                continue
            if not stat.S_ISREG(info.st_mode):
                raise InvalidPackage('Pakiet zawiera dowiązanie lub plik specjalny.')
            limit = min(MAX_BYTES - total, MANIFEST_LIMIT if current == 'manifest.json' else MAX_BYTES)
            data = read_file(parent, name, limit, private_source)
            if current == 'manifest.json' and data != raw_manifest:
                raise InvalidPackage('Manifest zmienił się w trakcie odczytu.')
            total += len(data)
            digest.update(b'F' + os.fsencode(current) + b'\0' + hashlib.sha256(data).digest())
            files.add(current)
            if destination is not None:
                with opened(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, destination) as copy:
                    with os.fdopen(copy, 'wb', closefd=False) as handle:
                        handle.write(data)

    visit(source, target, '', 0)
    if 'manifest.json' not in files:
        raise InvalidPackage('Manifest zmienił się w trakcie odczytu.')
    return {
        'manifest': base64.b64encode(raw_manifest).decode('ascii'),
        'digest': digest.hexdigest(),
        'popupPresent': isinstance(popup, str) and popup in files
    }


def main():
    operation, location, *arguments = sys.argv[1:]
    if operation == 'init':
        init_private(location, arguments[0])
        return {}
    if operation == 'check':
        parent_path, name = os.path.split(location)
        if name != 'package':
            raise InvalidPackage('Nieprawidłowy katalog dodatku.')
        with absolute_directory(parent_path, private_from=3) as parent:
            with opened(name, os.O_RDONLY | os.O_DIRECTORY, parent) as source:
                reviewed = scan(source, None, private_source=True)
            if arguments and arguments[0] == 'restore':
                reviewed['state'] = json.loads(read_file(parent, 'state.json', 4096, True))
            return reviewed
    if operation == 'copy':
        with absolute_directory(location) as source:
            with absolute_directory(arguments[0], private_from=3) as parent:
                with private_child(parent, 'package') as target:
                    return scan(source, target)
    raise InvalidPackage('Nieprawidłowa operacja dodatku.')


try:
    if sys.platform not in ('darwin', 'linux') or not hasattr(os, 'O_NOFOLLOW') or os.open not in os.supports_dir_fd:
        raise InvalidPackage('System nie zapewnia bezpiecznego odczytu katalogu dodatku.')
    print(json.dumps(main()))
except InvalidPackage as error:
    print(json.dumps({'error': str(error)}))
except (OSError, UnicodeError, ValueError, RecursionError):
    print(json.dumps({'error': 'Nie można bezpiecznie odczytać pakietu. Sprawdź manifest, prawa katalogu i dowiązania.'}))
