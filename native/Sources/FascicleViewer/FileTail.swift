import Foundation

/// Reopen the path on each poll so a rename, a new symlink target or a missing file can recover.
actor FileTail {
    let url: URL
    private var identity: FileIdentity?
    private var offset: UInt64 = 0
    private var boundary = Data()
    private var pending = Data()
    private var modified: timespec?

    private struct FileIdentity: Equatable {
        let device: dev_t
        let inode: ino_t
    }

    struct Batch: Sendable {
        var reset: Bool
        var events: [Event] = []
        var skipped = 0
        var partial = false
    }

    init(url: URL) {
        self.url = url
    }

    func poll() throws -> Batch {
        let fd = open(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else {
            throw CocoaError(.fileReadUnsupportedScheme)
        }
        let current = FileIdentity(device: info.st_dev, inode: info.st_ino)
        let size = UInt64(info.st_size)
        let time = info.st_mtimespec
        let changed = time.tv_sec != modified?.tv_sec || time.tv_nsec != modified?.tv_nsec
        var reset = current != identity || size < offset || (size == offset && changed)
        if !reset && size == offset { return Batch(reset: false, partial: !pending.isEmpty) }

        // A producer can truncate and grow past the old offset between two polls.
        if !reset && !boundary.isEmpty {
            try file.seek(toOffset: offset - UInt64(boundary.count))
            reset = try file.read(upToCount: boundary.count) != boundary
        }
        let start = reset ? 0 : offset
        try file.seek(toOffset: start)
        let bytes = try file.read(upToCount: Int(size - start)) ?? Data()
        var lines = reset ? Data() : pending
        lines.append(bytes)
        var batch = Batch(reset: reset)
        var cursor = lines.startIndex
        while let newline = lines[cursor...].firstIndex(of: 10) {
            try Task.checkCancellation()
            let line = lines[cursor..<newline]
            if let event = Event(line) {
                batch.events.append(event)
            } else if line.contains(where: { ![9, 13, 32].contains($0) }) {
                batch.skipped += 1
            }
            cursor = newline + 1
        }
        // A complete last object is readable even if the writer omitted the line break.
        pending = Data(lines[cursor...])
        if let event = Event(pending) {
            batch.events.append(event)
            pending.removeAll()
        }
        batch.partial = !pending.isEmpty
        if reset { boundary.removeAll() }
        boundary.append(bytes.suffix(256))
        boundary = Data(boundary.suffix(256))
        identity = current
        modified = time
        offset = start + UInt64(bytes.count)
        return batch
    }
}
