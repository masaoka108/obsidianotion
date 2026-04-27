import { App, Editor, MarkdownView, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder, requestUrl } from 'obsidian';

interface NotionSyncSettings {
	notionSecret: string;
	syncInterval: number; // in minutes
	lastSyncTime: number;
	autoDeleteMissingPages: boolean;
	rootFolderPath: string; // Root folder for all synced content (empty = vault root)
	imageFolderPath: string; // Path for storing images (empty = root)
	filteredPageIds: string[]; // List of Notion page IDs to exclude from sync
	syncPeriodDays: number; // Period (days) for incremental sync
	syncedPages: Record<string, { path: string; lastModified: string; notionId: string }>;
	syncedImages: Record<string, { path: string; notionUrl: string; hash: string }>; // Track synced images
}

const DEFAULT_SETTINGS: NotionSyncSettings = {
	notionSecret: '',
	syncInterval: 30,
	lastSyncTime: 0,
	autoDeleteMissingPages: true,
	rootFolderPath: '',
	imageFolderPath: 'attachments',
	filteredPageIds: [],
	syncPeriodDays: 7,
	syncedPages: {},
	syncedImages: {}
}

interface NotionPage {
	id: string;
	title: string;
	lastModified: string;
	parent?: string;
	type: 'page' | 'database';
}

interface NotionBlock {
	id: string;
	type: string;
	content: string;
	children?: NotionBlock[];
}

interface PageContext {
	parentName?: string;
	parentType?: 'page' | 'database';
	hierarchy?: string;
	breadcrumb?: string;
}

export default class ObsidiantionPlugin extends Plugin {
	settings: NotionSyncSettings;
	syncIntervalId: number | null = null;

	async onload() {
		await this.loadSettings();

		// Add ribbon icon for manual sync
		const ribbonIconEl = this.addRibbonIcon('sync', 'Sync with Notion', async (evt: MouseEvent) => {
			if (!this.settings.notionSecret) {
				new Notice('Please configure Notion secret key in settings first!');
				return;
			}
			await this.syncAllPages('incremental');
		});
		ribbonIconEl.addClass('obsidiantion-ribbon-class');

		// Add status bar item
		const statusBarItemEl = this.addStatusBarItem();
		statusBarItemEl.setText('Obsidiantion Ready');

		// Add command for manual sync
		this.addCommand({
			id: 'sync-notion-pages',
			name: 'Sync Notion Pages',
			callback: async () => {
				if (!this.settings.notionSecret) {
					new Notice('Please configure Notion secret key in settings first!');
					return;
				}
				await this.syncAllPages('incremental');
			}
		});

		// Add command to open sync settings
		this.addCommand({
			id: 'open-notion-sync-settings',
			name: 'Open Notion Sync Settings',
			callback: () => {
				// @ts-ignore
				this.app.setting.open();
				// @ts-ignore
				this.app.setting.openTabById('obsidiantion');
			}
		});

		// Add settings tab
		this.addSettingTab(new NotionSyncSettingTab(this.app, this));

		// Start automatic sync if configured
		this.startAutoSync();
	}

	onunload() {
		this.stopAutoSync();
	}

	startAutoSync() {
		if (this.settings.syncInterval > 0 && this.settings.notionSecret) {
			this.syncIntervalId = window.setInterval(async () => {
				await this.syncAllPages('incremental');
			}, this.settings.syncInterval * 60 * 1000);
		}
	}

	stopAutoSync() {
		if (this.syncIntervalId) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}
	}

	async makeNotionRequest(endpoint: string, method: string = 'GET', body?: any, retryCount: number = 0): Promise<any> {
		const url = `https://api.notion.com/v1/${endpoint}`;

		try {
			const timeoutMs = 30000;
			const response = await Promise.race([
				requestUrl({
					url: url,
					method: method,
					headers: {
						'Authorization': `Bearer ${this.settings.notionSecret}`,
						'Content-Type': 'application/json',
						'Notion-Version': '2022-06-28'
					},
					body: body ? JSON.stringify(body) : undefined,
					throw: false
				}),
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error(`Notion API timeout after ${timeoutMs / 1000}s: ${method} ${endpoint}`)), timeoutMs)
				)
			]);

			// Rate limit handling with retry
			if (response.status === 429) {
				if (retryCount >= 5) {
					throw new Error(`Notion API rate limit: max retries exceeded for ${endpoint}`);
				}
				const retryAfter = parseInt(response.headers?.['retry-after'] || '1', 10);
				const waitMs = Math.max(retryAfter * 1000, 1000) + retryCount * 500;
				console.warn(`Rate limited on ${endpoint}, waiting ${waitMs}ms (retry ${retryCount + 1}/5)`);
				await this.sleep(waitMs);
				return this.makeNotionRequest(endpoint, method, body, retryCount + 1);
			}

			if (response.status >= 400) {
				console.error(`Notion API ${method} ${endpoint} → ${response.status}`, response.json);
				throw new Error(`Notion API error ${response.status}: ${JSON.stringify(response.json)}`);
			}

			return response.json;
		} catch (error) {
			if (error.message?.startsWith('Notion API')) throw error;
			console.error('Notion API request failed:', error);
			throw new Error(`Notion API request failed: ${error.message}`);
		}
	}

	sleep(ms: number): Promise<void> {
		return new Promise(resolve => setTimeout(resolve, ms));
	}

	syncStartTime: number = 0;
	syncCutoffTime: number = 0; // 0 = no cutoff (initial sync)

	elapsed(): string {
		const ms = Date.now() - this.syncStartTime;
		const sec = Math.floor(ms / 1000);
		const min = Math.floor(sec / 60);
		const s = sec % 60;
		return min > 0 ? `${min}m${s}s` : `${s}s`;
	}

	async syncAllPages(mode: 'initial' | 'incremental' = 'incremental') {
		if (!this.settings.notionSecret) {
			new Notice('Notion client not configured');
			return;
		}

		try {
			this.syncStartTime = Date.now();
			console.log('Current plugin settings:', {
				rootFolderPath: this.settings.rootFolderPath,
				imageFolderPath: this.settings.imageFolderPath,
				autoDeleteMissingPages: this.settings.autoDeleteMissingPages,
				syncMode: mode,
				syncPeriodDays: this.settings.syncPeriodDays
			});

			if (mode === 'initial') {
				new Notice('Starting full Notion sync...');
			} else {
				new Notice(`Starting incremental sync (last ${this.settings.syncPeriodDays} days)...`);
			}

			// Get all pages from Notion workspace via search API
			let pages = await this.getAllNotionPages();

			// Set cutoff for incremental sync
			if (mode === 'incremental') {
				this.syncCutoffTime = Date.now() - this.settings.syncPeriodDays * 24 * 60 * 60 * 1000;
				const allCount = pages.length;
				pages = pages.filter(p => Date.parse(p.lastModified) >= this.syncCutoffTime);
				console.log(`[${this.elapsed()}] Incremental sync: ${pages.length}/${allCount} pages updated within ${this.settings.syncPeriodDays} days`);
			} else {
				this.syncCutoffTime = 0;
			}

			// Build parent→children map from search results (no additional API calls)
			const childrenMap = new Map<string, NotionPage[]>();
			for (const page of pages) {
				if (page.parent) {
					if (!childrenMap.has(page.parent)) {
						childrenMap.set(page.parent, []);
					}
					childrenMap.get(page.parent)!.push(page);
				}
			}
			console.log(`[${this.elapsed()}] Built children map: ${childrenMap.size} parents with children`);

			// Check for deleted pages and remove them (only in initial sync mode)
			if (mode === 'initial' && this.settings.autoDeleteMissingPages) {
				await this.removeDeletedPages(pages);
			}

			// Handle page moves before processing hierarchy
			await this.handlePageMoves(pages);

			// Phase 1.5: Create folder structure upfront
			new Notice('Creating folder structure...');
			const folderCount = await this.createFolderStructure(pages, childrenMap);
			new Notice(`Created ${folderCount} folders. Starting content sync...`);
			console.log(`[${this.elapsed()}] Phase 1.5: Created ${folderCount} folders`);

			// Phase 2: Process root pages and their hierarchies
			await this.processNotionHierarchy(pages, childrenMap);

			this.settings.lastSyncTime = Date.now();
			await this.saveSettings();

			const syncedCount = Object.keys(this.settings.syncedPages).length;
			console.log(`[${this.elapsed()}] Sync completed (${mode}): ${syncedCount} pages synced`);
			new Notice(`Sync completed! ${syncedCount} pages synced.`);
		} catch (error) {
			console.error('Sync failed:', error);
			new Notice(`Sync failed: ${error.message}`);
		}
	}

	async getAllNotionPages(): Promise<NotionPage[]> {
		const pages: NotionPage[] = [];
		let cursor: string | undefined;

		do {
			const searchBody: any = {
				filter: {
					property: 'object',
					value: 'page'
				},
				page_size: 100
			};

			if (cursor) {
				searchBody.start_cursor = cursor;
			}

			const response = await this.makeNotionRequest('search', 'POST', searchBody);

			console.log(`[${this.elapsed()}] Search API returned ${response.results.length} pages`);

			for (const page of response.results) {
				if ('properties' in page && 'last_edited_time' in page) {
					const title = this.extractPageTitle(page);
					const parent = 'parent' in page && page.parent ?
						(page.parent.type === 'page_id' ? page.parent.page_id :
							page.parent.type === 'database_id' ? page.parent.database_id : undefined) : undefined;

					// console.log(`Found page: "${title}" (${page.id}), parent: ${parent || 'none'}, parent_type: ${page.parent?.type}`);

					// Skip filtered pages
					if (this.isPageFiltered(page.id)) {
						console.log(`[${this.elapsed()}] Skipping filtered page: ${title} (${page.id})`);
						continue;
					}

					pages.push({
						id: page.id,
						title: title,
						lastModified: page.last_edited_time,
						parent: parent,
						type: 'page'
					});
				}
			}

			cursor = response.next_cursor || undefined;
		} while (cursor);

		// Also get databases
		cursor = undefined;
		do {
			const searchBody: any = {
				filter: {
					property: 'object',
					value: 'database'
				},
				page_size: 100
			};

			if (cursor) {
				searchBody.start_cursor = cursor;
			}

			const response = await this.makeNotionRequest('search', 'POST', searchBody);

			console.log(`[${this.elapsed()}] Search API returned ${response.results.length} databases`);

			for (const db of response.results) {
				if ('title' in db && 'last_edited_time' in db) {
					const title = (db.title as any[]).map((t: any) => t.plain_text).join('');
					// console.log(`Found database: "${title}" (${db.id}), parent_type: ${db.parent?.type}`);
					const parent = 'parent' in db && db.parent && db.parent.type === 'page_id' ?
						db.parent.page_id : undefined;

					// Skip filtered databases
					if (this.isPageFiltered(db.id)) {
						console.log(`[${this.elapsed()}] Skipping filtered database: ${title} (${db.id})`);
						continue;
					}

					pages.push({
						id: db.id,
						title: title,
						lastModified: db.last_edited_time,
						parent: parent,
						type: 'database'
					});
				}
			}

			cursor = response.next_cursor || undefined;
		} while (cursor);

		return pages;
	}

	async removeDeletedPages(currentPages: NotionPage[]) {
		const currentPageIds = new Set(currentPages.map(page => page.id));
		const deletedPages: string[] = [];
		const filesToDelete: string[] = [];

		// Find pages that were previously synced but no longer exist in Notion OR are now filtered out
		for (const [pageId, syncRecord] of Object.entries(this.settings.syncedPages)) {
			if (!currentPageIds.has(pageId) || this.isPageFiltered(pageId)) {
				deletedPages.push(pageId);
				filesToDelete.push(syncRecord.path);
			}
		}

		if (deletedPages.length === 0) {
			return;
		}

		new Notice(`Found ${deletedPages.length} deleted/filtered pages, removing from Obsidian...`);

		// Remove files from Obsidian vault
		for (const filePath of filesToDelete) {
			try {
				const file = this.app.vault.getAbstractFileByPath(filePath);
				if (file) {
					await this.app.vault.delete(file);
					console.log(`[${this.elapsed()}] Deleted file: ${filePath}`);
				}
			} catch (error) {
				console.error(`Failed to delete file ${filePath}:`, error);
			}
		}

		// Clean up empty folders
		await this.cleanupEmptyFolders();

		// Clean up orphaned images
		await this.cleanupOrphanedImages();

		// Remove from sync records
		for (const pageId of deletedPages) {
			delete this.settings.syncedPages[pageId];
		}

		await this.saveSettings();

		if (deletedPages.length > 0) {
			new Notice(`Removed ${deletedPages.length} deleted/filtered pages from Obsidian`);
		}
	}

	async cleanupEmptyFolders() {
		// Get all folders in the vault
		const folders = this.app.vault.getAllLoadedFiles()
			.filter(file => file instanceof TFolder) as TFolder[];

		// Sort by path length (deepest first) to clean up from bottom up
		folders.sort((a, b) => b.path.length - a.path.length);

		for (const folder of folders) {
			try {
				// Check if folder is empty
				const children = folder.children;
				if (children.length === 0) {
					// Check if this folder was created by our plugin
					// (contains only files that were synced from Notion)
					const wasSyncedFolder = Object.values(this.settings.syncedPages)
						.some(record => record.path.startsWith(folder.path + '/'));

					if (wasSyncedFolder) {
						await this.app.vault.delete(folder);
						console.log(`[${this.elapsed()}] Deleted empty folder: ${folder.path}`);
					}
				}
			} catch (error) {
				console.error(`Failed to delete empty folder ${folder.path}:`, error);
			}
		}
	}

	async cleanupOrphanedImages() {
		const orphanedImages: string[] = [];
		const allFileContents = new Set<string>();

		// Collect all content from synced markdown files
		for (const syncRecord of Object.values(this.settings.syncedPages)) {
			try {
				const file = this.app.vault.getAbstractFileByPath(syncRecord.path);
				if (file instanceof TFile) {
					const content = await this.app.vault.read(file);
					allFileContents.add(content);
				}
			} catch (error) {
				console.error(`Failed to read file ${syncRecord.path}:`, error);
			}
		}

		// Check each synced image to see if it's still referenced
		for (const [imageUrl, imageRecord] of Object.entries(this.settings.syncedImages)) {
			let isReferenced = false;

			// Check if any file content references this image
			for (const content of allFileContents) {
				if (content.includes(imageRecord.path)) {
					isReferenced = true;
					break;
				}
			}

			if (!isReferenced) {
				orphanedImages.push(imageRecord.path);

				// Delete the orphaned image file
				try {
					const imageFile = this.app.vault.getAbstractFileByPath(imageRecord.path);
					if (imageFile) {
						await this.app.vault.delete(imageFile);
						console.log(`[${this.elapsed()}] Deleted orphaned image: ${imageRecord.path}`);
					}
				} catch (error) {
					console.error(`Failed to delete orphaned image ${imageRecord.path}:`, error);
				}

				// Remove from sync records
				delete this.settings.syncedImages[imageUrl];
			}
		}

		if (orphanedImages.length > 0) {
			console.log(`[${this.elapsed()}] Cleaned up ${orphanedImages.length} orphaned images`);
			await this.saveSettings();
		}
	}

	async handlePageMoves(currentPages: NotionPage[]) {
		const movedPages: Array<{ pageId: string, oldPath: string, newPath: string }> = [];

		// Create a map of current pages for quick lookup
		const currentPagesMap = new Map(currentPages.map(page => [page.id, page]));

		// Check each previously synced page to see if its location has changed
		for (const [pageId, syncRecord] of Object.entries(this.settings.syncedPages)) {
			const currentPage = currentPagesMap.get(pageId);

			if (currentPage) {
				// Calculate what the new path should be based on current page hierarchy
				const newPath = await this.calculatePagePath(currentPage, currentPages);

				if (newPath !== syncRecord.path) {
					movedPages.push({
						pageId: pageId,
						oldPath: syncRecord.path,
						newPath: newPath
					});
				}
			}
		}

		if (movedPages.length === 0) {
			return;
		}

		new Notice(`Found ${movedPages.length} moved pages, updating locations...`);

		// Move files in Obsidian
		for (const move of movedPages) {
			try {
				const oldFile = this.app.vault.getAbstractFileByPath(move.oldPath);
				if (oldFile instanceof TFile) {
					// Ensure the new directory exists
					const newDir = move.newPath.substring(0, move.newPath.lastIndexOf('/'));
					if (newDir) {
						await this.ensureFolder(newDir);
					}

					// Move the file
					await this.app.vault.rename(oldFile, move.newPath);
					console.log(`[${this.elapsed()}] Moved file from ${move.oldPath} to ${move.newPath}`);

					// Update sync record
					this.settings.syncedPages[move.pageId].path = move.newPath;
				}
			} catch (error) {
				console.error(`Failed to move file from ${move.oldPath} to ${move.newPath}:`, error);
			}
		}

		// Clean up empty folders after moving files
		await this.cleanupEmptyFolders();

		await this.saveSettings();

		if (movedPages.length > 0) {
			new Notice(`Moved ${movedPages.length} pages to new locations`);
		}
	}

	async calculatePagePath(page: NotionPage, allPages: NotionPage[]): Promise<string> {
		const pageName = this.sanitizeFileName(page.title);

		if (!page.parent) {
			// Root (workspace-level) page: place inside _root_pages/ so the
			// vault root never accumulates loose .md files.
			return this.buildFullPath(`_root_pages/${pageName}.md`);
		}

		const pathParts: string[] = [];
		let currentPageId: string | undefined = page.parent;
		const visitedIds = new Set<string>();

		// Traverse up the hierarchy to build the path
		while (currentPageId) {
			if (visitedIds.has(currentPageId)) break;
			visitedIds.add(currentPageId);

			const parentPage = allPages.find(p => p.id === currentPageId);
			if (!parentPage) break;

			// Every ancestor (page or database) becomes a folder
			pathParts.unshift(this.sanitizeFileName(parentPage.title));
			currentPageId = parentPage.parent;

			// Stop at root pages
			if (!parentPage.parent) break;
		}

		// Check if this page has children (determines if it's a folder+file or just a file)
		const hasChildren = allPages.some(p => p.parent === page.id);

		if (hasChildren) {
			// Page with children → folder/pageName/pageName.md
			pathParts.push(pageName, pageName + '.md');
		} else {
			// Leaf page → folder/pageName.md
			pathParts.push(pageName + '.md');
		}

		return this.buildFullPath(pathParts.join('/'));
	}

	extractPageTitle(page: any): string {
		const titleProperty = Object.values(page.properties).find((prop: any) => prop.type === 'title') as any;
		if (titleProperty && titleProperty.title && titleProperty.title.length > 0) {
			return titleProperty.title.map((t: any) => t.plain_text).join('');
		}
		return 'Untitled';
	}

	async createFolderStructure(pages: NotionPage[], childrenMap: Map<string, NotionPage[]>): Promise<number> {
		const allPageIds = new Set(pages.map(p => p.id));
		const rootPages = pages.filter(page =>
			!page.parent ||
			page.parent === 'workspace' ||
			!allPageIds.has(page.parent)
		);

		let folderCount = 0;
		const createdFolders = new Set<string>();

		const createFoldersRecursively = async (pageId: string, currentPath: string, depth: number) => {
			if (depth > 20) return; // Safety limit
			const folderPath = this.buildFullPath(currentPath);
			if (!createdFolders.has(folderPath)) {
				createdFolders.add(folderPath);
				await this.ensureFolder(folderPath);
				folderCount++;
			}

			const children = childrenMap.get(pageId) || [];
			for (const child of children) {
				const childName = this.sanitizeFileName(child.title);
				if (child.type === 'database') {
					// DB → subfolder
					const dbPath = `${currentPath}/${childName}`;
					if (!createdFolders.has(this.buildFullPath(dbPath))) {
						createdFolders.add(this.buildFullPath(dbPath));
						await this.ensureFolder(this.buildFullPath(dbPath));
						folderCount++;
					}
					// DB entries that have children → subfolders
					const entries = childrenMap.get(child.id) || [];
					for (const entry of entries) {
						const entryChildren = childrenMap.get(entry.id) || [];
						if (entryChildren.length > 0) {
							await createFoldersRecursively(entry.id, `${dbPath}/${this.sanitizeFileName(entry.title)}`, depth + 1);
						}
					}
				} else {
					// Page with children → folder
					const pageChildren = childrenMap.get(child.id) || [];
					if (pageChildren.length > 0) {
						await createFoldersRecursively(child.id, `${currentPath}/${childName}`, depth + 1);
					}
				}
			}
		};

		for (const rootPage of rootPages) {
			const folderName = this.sanitizeFileName(rootPage.title);
			const children = childrenMap.get(rootPage.id) || [];
			if (children.length > 0 || rootPage.type === 'database') {
				await createFoldersRecursively(rootPage.id, folderName, 0);
			}
		}

		return folderCount;
	}

	async processNotionHierarchy(pages: NotionPage[], childrenMap: Map<string, NotionPage[]>) {
		const allPageIds = new Set(pages.map(p => p.id));
		const rootPages = pages.filter(page =>
			!page.parent ||
			page.parent === 'workspace' ||
			!allPageIds.has(page.parent)
		);
		const visited = new Set<string>();

		console.log(`[${this.elapsed()}] Total pages/databases from search: ${pages.length}`);
		console.log(`[${this.elapsed()}] Root pages found: ${rootPages.length}`);
		for (const rp of rootPages) {
			console.log(`[${this.elapsed()}]   Root: "${rp.title}" (${rp.id}), type: ${rp.type}, parent: ${rp.parent || 'none'}`);
		}

		let processedRoots = 0;
		for (const rootPage of rootPages) {
			const folderName = this.sanitizeFileName(rootPage.title);

			// Sync root page itself as a Markdown file inside _root_pages/
			// to keep the vault root free of stray .md files.
			if (rootPage.type === 'page') {
				await this.ensureFolder(this.buildFullPath('_root_pages'));
				const rootFilePath = this.buildFullPath(`_root_pages/${folderName}.md`);
				const context: PageContext = {
					parentName: undefined,
					parentType: 'page',
					hierarchy: rootPage.title,
					breadcrumb: rootPage.title
				};
				await this.syncPageToFile(rootPage, rootFilePath, context);
			}

			await this.processPageRecursively(
				rootPage, folderName, [rootPage.title], visited, childrenMap, -1
			);
			processedRoots++;

			// Save progress periodically and notify
			if (processedRoots % 5 === 0) {
				await this.saveSettings();
				const syncedCount = Object.keys(this.settings.syncedPages).length;
				console.log(`[${this.elapsed()}] Progress: ${processedRoots}/${rootPages.length} roots, ${syncedCount} pages synced`);
				new Notice(`Syncing... ${syncedCount} pages done (${processedRoots}/${rootPages.length} roots)`);
			}
		}
		// Final save
		await this.saveSettings();
	}

	async discoverChildren(pageId: string): Promise<Array<{ id: string; type: 'child_page' | 'child_database'; title: string }>> {
		const children: Array<{ id: string; type: 'child_page' | 'child_database'; title: string }> = [];
		let cursor: string | undefined;

		do {
			const params = new URLSearchParams({ page_size: '100' });
			if (cursor) params.append('start_cursor', cursor);

			try {
				const response = await this.makeNotionRequest(`blocks/${pageId}/children?${params.toString()}`);

				for (const block of response.results) {
					if (block.type === 'child_page') {
						children.push({
							id: block.id,
							type: 'child_page',
							title: block.child_page?.title || 'Untitled'
						});
					} else if (block.type === 'child_database') {
						// Fetch actual database metadata for title
						let dbTitle = block.child_database?.title || '';
						if (!dbTitle || dbTitle === 'Untitled') {
							try {
								const dbMeta = await this.makeNotionRequest(`databases/${block.id}`);
								dbTitle = (dbMeta.title as any[])?.map((t: any) => t.plain_text).join('') || 'Untitled';
								console.log(`[${this.elapsed()}] Resolved DB title: "${dbTitle}" for ${block.id}`);
							} catch (err) {
								console.warn(`Could not fetch DB metadata for ${block.id}, skipping:`, err.message);
								continue; // Skip databases we can't access
							}
						}
						children.push({
							id: block.id,
							type: 'child_database',
							title: dbTitle
						});
					}
				}

				cursor = response.next_cursor || undefined;
			} catch (error) {
				console.error(`Failed to discover children for ${pageId}:`, error);
				break;
			}
		} while (cursor);

		return children;
	}

	async fetchDatabaseEntries(databaseId: string): Promise<Array<{ id: string; title: string; lastModified: string }>> {
		const entries: Array<{ id: string; title: string; lastModified: string }> = [];
		let cursor: string | undefined;

		do {
			const body: any = { page_size: 100 };
			if (cursor) body.start_cursor = cursor;

			try {
				const response = await this.makeNotionRequest(`databases/${databaseId}/query`, 'POST', body);

				for (const page of response.results) {
					const title = this.extractPageTitle(page);
					entries.push({
						id: page.id,
						title: title,
						lastModified: page.last_edited_time
					});
				}

				cursor = response.next_cursor || undefined;
			} catch (error) {
				console.error(`Failed to query database ${databaseId}:`, error);
				break;
			}
		} while (cursor);

		return entries;
	}

	async processPageRecursively(
		page: NotionPage,
		currentPath: string,
		breadcrumbParts: string[],
		visited: Set<string>,
		childrenMap: Map<string, NotionPage[]>,
		remainingDepth: number = -1  // -1 = unlimited, >0 = limited
	) {
		if (visited.has(page.id)) return;
		if (remainingDepth === 0) return;
		visited.add(page.id);

		// Get children from pre-built map (no API call!)
		const mapChildren = childrenMap.get(page.id) || [];

		// For pages with no children in map and depth is unlimited,
		// fall back to Blocks API to discover inline DBs not in search results
		let discoveredChildren: Array<{ id: string; type: 'child_page' | 'child_database'; title: string }> = [];
		if (mapChildren.length === 0 && remainingDepth === -1) {
			discoveredChildren = await this.discoverChildren(page.id);
		}

		const hasChildren = mapChildren.length > 0 || discoveredChildren.length > 0;
		if (!hasChildren) return;  // Leaf page, no folder needed

		const folderPath = this.buildFullPath(currentPath);
		await this.ensureFolder(folderPath);

		console.log(`[${this.elapsed()}] Page "${page.title}" → ${mapChildren.length} from map, ${discoveredChildren.length} from API (depth: ${remainingDepth})`);

		// Process children from search API map (fast path, no extra API calls)
		for (const child of mapChildren) {
			if (visited.has(child.id)) continue;
			if (this.isPageFiltered(child.id)) continue;

			const childName = this.sanitizeFileName(child.title);
			const childBreadcrumb = [...breadcrumbParts, child.title];

			if (child.type === 'database') {
				visited.add(child.id);
				const dbPath = `${currentPath}/${childName}`;
				await this.ensureFolder(this.buildFullPath(dbPath));

				// Get DB entries from map (pages whose parent is this DB)
				const dbEntries = childrenMap.get(child.id) || [];
				console.log(`[${this.elapsed()}] Database "${child.title}" has ${dbEntries.length} entries (from map)`);

				for (const entry of dbEntries) {
					if (visited.has(entry.id)) continue;
					if (this.isPageFiltered(entry.id)) continue;

					const entryName = this.sanitizeFileName(entry.title);
					const entryBreadcrumb = [...childBreadcrumb, entry.title];
					const filePath = this.buildFullPath(`${dbPath}/${entryName}.md`);

					const context: PageContext = {
						parentName: child.title,
						parentType: 'database',
						hierarchy: childBreadcrumb.join(' > '),
						breadcrumb: entryBreadcrumb.join(' > ')
					};
					await this.syncPageToFile(entry, filePath, context);

					// Recurse into entry's children with depth limit of 3
					await this.processPageRecursively(
						entry, `${dbPath}/${entryName}`,
						entryBreadcrumb, visited, childrenMap, 3
					);
				}
			} else {
				// Regular page
				const childPath = `${currentPath}/${childName}`;
				const context: PageContext = {
					parentName: page.title,
					parentType: 'page',
					hierarchy: breadcrumbParts.join(' > '),
					breadcrumb: childBreadcrumb.join(' > ')
				};

				const filePath = this.buildFullPath(`${childPath}.md`);
				await this.syncPageToFile(child, filePath, context);

				const nextDepth = remainingDepth === -1 ? -1 : remainingDepth - 1;
				await this.processPageRecursively(
					child, childPath,
					childBreadcrumb, visited, childrenMap, nextDepth
				);
			}
		}

		// Process children discovered via Blocks API (fallback for inline DBs)
		for (const child of discoveredChildren) {
			if (visited.has(child.id)) continue;
			if (this.isPageFiltered(child.id)) continue;

			const childName = this.sanitizeFileName(child.title);
			const childBreadcrumb = [...breadcrumbParts, child.title];

			if (child.type === 'child_database') {
				visited.add(child.id);
				const dbPath = `${currentPath}/${childName}`;
				await this.ensureFolder(this.buildFullPath(dbPath));

				const dbEntries = await this.fetchDatabaseEntries(child.id);
				console.log(`[${this.elapsed()}] Database "${child.title}" has ${dbEntries.length} entries (from API)`);

				for (const entry of dbEntries) {
					if (visited.has(entry.id)) continue;
					if (this.isPageFiltered(entry.id)) continue;

					const entryName = this.sanitizeFileName(entry.title);
					const entryBreadcrumb = [...childBreadcrumb, entry.title];
					const filePath = this.buildFullPath(`${dbPath}/${entryName}.md`);
					const entryPage: NotionPage = {
						id: entry.id,
						title: entry.title,
						lastModified: entry.lastModified,
						parent: child.id,
						type: 'page'
					};
					const context: PageContext = {
						parentName: child.title,
						parentType: 'database',
						hierarchy: childBreadcrumb.join(' > '),
						breadcrumb: entryBreadcrumb.join(' > ')
					};
					await this.syncPageToFile(entryPage, filePath, context);

					await this.processPageRecursively(
						entryPage, `${dbPath}/${entryName}`,
						entryBreadcrumb, visited, childrenMap, 3
					);
				}
			} else {
				const childPath = `${currentPath}/${childName}`;
				const childPage: NotionPage = {
					id: child.id,
					title: child.title,
					lastModified: '',
					parent: page.id,
					type: 'page'
				};

				try {
					const pageData = await this.makeNotionRequest(`pages/${child.id}`);
					childPage.lastModified = pageData.last_edited_time || '';
				} catch (error) {
					console.error(`Failed to fetch page details for ${child.id}:`, error);
				}

				const context: PageContext = {
					parentName: page.title,
					parentType: 'page',
					hierarchy: breadcrumbParts.join(' > '),
					breadcrumb: childBreadcrumb.join(' > ')
				};

				const filePath = this.buildFullPath(`${childPath}.md`);
				await this.syncPageToFile(childPage, filePath, context);

				await this.processPageRecursively(
					childPage, childPath,
					childBreadcrumb, visited, childrenMap, -1
				);
			}
		}

		// Clean up empty folders
		try {
			const folder = this.app.vault.getAbstractFileByPath(folderPath);
			if (folder instanceof TFolder && folder.children.length === 0) {
				await this.app.vault.delete(folder);
			}
		} catch (error) {
			// Ignore cleanup errors
		}
	}

	syncCounter: number = 0;
	pageTitleCache: Map<string, string> = new Map();

	async resolvePageTitle(pageId: string): Promise<string> {
		if (this.pageTitleCache.has(pageId)) {
			return this.pageTitleCache.get(pageId)!;
		}
		try {
			const page = await this.makeNotionRequest(`pages/${pageId}`);
			const title = this.extractPageTitle(page);
			this.pageTitleCache.set(pageId, title);
			return title;
		} catch (error) {
			console.warn(`Could not resolve title for page ${pageId}`);
			return pageId;
		}
	}

	async syncPageToFile(page: NotionPage, filePath: string, context: PageContext = {}) {
		// Skip pages outside the sync period (incremental mode)
		if (this.syncCutoffTime > 0 && Date.parse(page.lastModified) < this.syncCutoffTime) {
			return;
		}

		// Check if file already exists and if it needs updating
		const existingFile = this.app.vault.getAbstractFileByPath(filePath);
		const syncRecord = this.settings.syncedPages[page.id];

		if (syncRecord && existingFile && syncRecord.lastModified === page.lastModified) {
			// No update needed
			return;
		}

		try {
			// Get page content from Notion
			const content = await this.getPageContent(page, context);

			if (existingFile instanceof TFile) {
				await this.app.vault.modify(existingFile, content);
				console.log(`[${this.elapsed()}] Updated MD: ${filePath}`);
			} else {
				await this.app.vault.create(filePath, content);
				console.log(`[${this.elapsed()}] Created MD: ${filePath}`);
			}

			// Update sync record
			this.settings.syncedPages[page.id] = {
				path: filePath,
				lastModified: page.lastModified,
				notionId: page.id
			};

			// Batch save every 10 pages for performance + resume capability
			this.syncCounter++;
			if (this.syncCounter % 10 === 0) {
				await this.saveSettings();
				console.log(`[${this.elapsed()}] Saved progress: ${Object.keys(this.settings.syncedPages).length} pages synced`);
			}
		} catch (error) {
			console.error(`Failed to sync page ${page.title}:`, error);
		}
	}

	async getPageContent(page: NotionPage, context: PageContext = {}): Promise<string> {
		const blocks = await this.getPageBlocks(page.id);
		const pageData = await this.getPageProperties(page.id);

		const frontmatter = await this.convertPropertiesToFrontmatter(pageData.properties, page.id, context, pageData.created_time, pageData.last_edited_time);

		let content = frontmatter;
		content += `# ${page.title}\n\n`;
		content += this.convertBlocksToMarkdown(blocks);
		return content;
	}

	async getPageBlocks(pageId: string): Promise<NotionBlock[]> {
		const blocks: NotionBlock[] = [];
		let cursor: string | undefined;

		do {
			const endpoint = `blocks/${pageId}/children`;
			const params = new URLSearchParams();
			params.append('page_size', '100');
			if (cursor) {
				params.append('start_cursor', cursor);
			}

			const response = await this.makeNotionRequest(`${endpoint}?${params.toString()}`);

			for (const block of response.results) {
				blocks.push(await this.convertNotionBlock(block));
			}

			cursor = response.next_cursor || undefined;
		} while (cursor);

		return blocks;
	}

	async getPageProperties(pageId: string): Promise<{ properties: any; created_time?: string; last_edited_time?: string }> {
		try {
			const response = await this.makeNotionRequest(`pages/${pageId}`);
			return {
				properties: response.properties || {},
				created_time: response.created_time,
				last_edited_time: response.last_edited_time
			};
		} catch (error) {
			console.error(`Failed to get properties for page ${pageId}:`, error);
			return { properties: {} };
		}
	}

	extractTagsFromProperties(properties: any): string[] {
		const tags: string[] = [];

		// Iterate through all properties
		for (const [propertyName, property] of Object.entries(properties)) {
			const prop = property as any;

			// Check for select property type
			if (prop.type === 'select' && prop.select && prop.select.name) {
				// Sanitize the tag name to be valid for Obsidian
				const tagName = this.sanitizeTagName(prop.select.name);
				if (tagName) {
					tags.push(tagName);
				}
			}

			// Check for multi_select property type
			if (prop.type === 'multi_select' && prop.multi_select && Array.isArray(prop.multi_select)) {
				for (const option of prop.multi_select) {
					if (option.name) {
						const tagName = this.sanitizeTagName(option.name);
						if (tagName) {
							tags.push(tagName);
						}
					}
				}
			}
		}

		return tags;
	}

	sanitizeTagName(name: string): string {
		// Remove or replace characters that are not valid in Obsidian tags
		// Obsidian tags can contain letters, numbers, underscores, and hyphens
		// but cannot contain spaces or special characters
		return name
			.replace(/[^\w\-]/g, '_') // Replace non-word characters (except hyphens) with underscores
			.replace(/^_+|_+$/g, '') // Remove leading and trailing underscores
			.replace(/_+/g, '_'); // Replace multiple underscores with single underscore
	}

	async convertPropertiesToFrontmatter(properties: any, pageId: string, context: PageContext, createdTime?: string, lastEditedTime?: string): Promise<string> {
		const entries: Array<{ key: string; value: string }> = [];
		const usedKeys = new Set<string>();

		// Add metadata
		entries.push({ key: 'notion_id', value: this.formatYamlValue(pageId) });
		if (createdTime) {
			entries.push({ key: 'created_at', value: this.formatYamlValue(createdTime) });
		}
		if (lastEditedTime) {
			entries.push({ key: 'updated_at', value: this.formatYamlValue(lastEditedTime) });
		}
		if (context.parentName) {
			entries.push({ key: 'parent_name', value: this.formatYamlValue(context.parentName) });
		}
		if (context.parentType) {
			entries.push({ key: 'parent_type', value: this.formatYamlValue(context.parentType) });
		}
		if (context.hierarchy) {
			entries.push({ key: 'hierarchy', value: this.formatYamlValue(context.hierarchy) });
		}
		if (context.breadcrumb) {
			entries.push({ key: 'breadcrumb', value: this.formatYamlValue(context.breadcrumb) });
		}
		entries.push({ key: 'synced_at', value: this.formatYamlValue(new Date().toISOString()) });

		for (const key of ['notion_id', 'created_at', 'updated_at', 'parent_name', 'parent_type', 'hierarchy', 'breadcrumb', 'synced_at']) {
			usedKeys.add(key);
		}

		// Collect tags from select/multi_select
		const tags = this.extractTagsFromProperties(properties);

		// Process all properties
		for (const [propertyName, property] of Object.entries(properties)) {
			const prop = property as any;

			// Skip title property (redundant with H1)
			if (prop.type === 'title') continue;

			let value = this.extractPropertyValue(prop);
			if (value === null || value === undefined) continue;

			// Resolve relation IDs to page titles
			if (prop.type === 'relation' && Array.isArray(value) && value.length > 0) {
				const titles = await Promise.all(
					value.map((id: string) => this.resolvePageTitle(id))
				);
				value = titles;
			}

			// Generate unique YAML key
			let yamlKey = this.sanitizeYamlKey(propertyName);
			if (!yamlKey) continue;
			if (usedKeys.has(yamlKey)) {
				let suffix = 2;
				while (usedKeys.has(`${yamlKey}_${suffix}`)) suffix++;
				yamlKey = `${yamlKey}_${suffix}`;
			}
			usedKeys.add(yamlKey);

			// Format value as YAML
			if (Array.isArray(value)) {
				if (value.length === 0) continue;
				const arrayLines = value.map(v => `  - ${this.formatYamlValue(String(v))}`).join('\n');
				entries.push({ key: yamlKey, value: `\n${arrayLines}` });
			} else if (typeof value === 'boolean') {
				entries.push({ key: yamlKey, value: String(value) });
			} else if (typeof value === 'number') {
				entries.push({ key: yamlKey, value: String(value) });
			} else {
				const strVal = String(value);
				if (!strVal) continue;
				const truncated = strVal.length > 500 ? strVal.slice(0, 500) + '...' : strVal;
				entries.push({ key: yamlKey, value: this.formatYamlValue(truncated) });
			}
		}

		// Add tags
		if (tags.length > 0) {
			const tagLines = tags.map(t => `  - ${this.formatYamlValue(t)}`).join('\n');
			entries.push({ key: 'tags', value: `\n${tagLines}` });
		}

		if (entries.length === 0) return '';

		const yamlLines = entries.map(e => `${e.key}: ${e.value}`).join('\n');
		return `---\n${yamlLines}\n---\n\n`;
	}

	extractPropertyValue(prop: any): any {
		switch (prop.type) {
			case 'rich_text':
				return prop.rich_text?.map((t: any) => t.plain_text).join('') || null;
			case 'number':
				return prop.number;
			case 'select':
				return prop.select?.name || null;
			case 'multi_select':
				return prop.multi_select?.map((o: any) => o.name) || [];
			case 'date': {
				if (!prop.date) return null;
				if (prop.date.end) return `${prop.date.start} ~ ${prop.date.end}`;
				return prop.date.start;
			}
			case 'checkbox':
				return prop.checkbox;
			case 'url':
				return prop.url || null;
			case 'email':
				return prop.email || null;
			case 'phone_number':
				return prop.phone_number || null;
			case 'people':
				return prop.people?.map((p: any) => p.name || p.id) || [];
			case 'files':
				return prop.files?.map((f: any) =>
					f.name || f.external?.url || f.file?.url || ''
				).filter((v: string) => v) || [];
			case 'relation':
				return prop.relation?.map((r: any) => r.id) || [];
			case 'formula': {
				if (!prop.formula) return null;
				switch (prop.formula.type) {
					case 'string': return prop.formula.string;
					case 'number': return prop.formula.number;
					case 'boolean': return prop.formula.boolean;
					case 'date': return prop.formula.date?.start || null;
					default: return null;
				}
			}
			case 'rollup': {
				if (!prop.rollup) return null;
				switch (prop.rollup.type) {
					case 'number': return prop.rollup.number;
					case 'date': return prop.rollup.date?.start || null;
					case 'array': return null; // Too complex for simple YAML
					default: return null;
				}
			}
			case 'status':
				return prop.status?.name || null;
			case 'created_time':
				return prop.created_time || null;
			case 'last_edited_time':
				return prop.last_edited_time || null;
			case 'created_by':
				return prop.created_by?.name || prop.created_by?.id || null;
			case 'last_edited_by':
				return prop.last_edited_by?.name || prop.last_edited_by?.id || null;
			case 'unique_id': {
				if (!prop.unique_id) return null;
				const prefix = prop.unique_id.prefix || '';
				const num = prop.unique_id.number;
				return prefix ? `${prefix}-${num}` : String(num);
			}
			default:
				return null;
		}
	}

	sanitizeYamlKey(name: string): string {
		return name
			.toLowerCase()
			.replace(/\s+/g, '_')
			.replace(/[^a-z0-9_\u3000-\u9fff\u4e00-\u9faf\u3040-\u309f\u30a0-\u30ff]/g, '')
			.replace(/^_+|_+$/g, '')
			.replace(/_+/g, '_');
	}

	formatYamlValue(value: string): string {
		if (!value) return '""';
		if (/[:\#\'\"\[\]\{\}\n\r|>,]/.test(value) || value.startsWith(' ') || value.endsWith(' ') || value === 'true' || value === 'false' || value === 'null') {
			return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
		}
		return value;
	}

	async convertNotionBlock(block: any): Promise<NotionBlock> {
		const notionBlock: NotionBlock = {
			id: block.id,
			type: block.type,
			content: ''
		};

		switch (block.type) {
			case 'paragraph':
				notionBlock.content = this.extractRichText(block.paragraph.rich_text);
				break;
			case 'heading_1':
				notionBlock.content = `# ${this.extractRichText(block.heading_1.rich_text)}`;
				break;
			case 'heading_2':
				notionBlock.content = `## ${this.extractRichText(block.heading_2.rich_text)}`;
				break;
			case 'heading_3':
				notionBlock.content = `### ${this.extractRichText(block.heading_3.rich_text)}`;
				break;
			case 'bulleted_list_item':
				notionBlock.content = `- ${this.extractRichText(block.bulleted_list_item.rich_text)}`;
				break;
			case 'numbered_list_item':
				notionBlock.content = `1. ${this.extractRichText(block.numbered_list_item.rich_text)}`;
				break;
			case 'code':
				const language = block.code.language || '';
				const code = this.extractRichText(block.code.rich_text);
				notionBlock.content = `\`\`\`${language}\n${code}\n\`\`\``;
				break;
			case 'to_do':
				const checked = block.to_do.checked ? 'x' : ' ';
				notionBlock.content = `- [${checked}] ${this.extractRichText(block.to_do.rich_text)}`;
				break;
			case 'toggle':
				notionBlock.content = `- ${this.extractRichText(block.toggle.rich_text)}`;
				break;
			case 'quote':
				notionBlock.content = `> ${this.extractRichText(block.quote.rich_text)}`;
				break;
			case 'callout':
				const calloutIcon = block.callout.icon?.emoji || '💡';
				notionBlock.content = `> ${calloutIcon} ${this.extractRichText(block.callout.rich_text)}`;
				break;
			case 'divider':
				notionBlock.content = '---';
				break;
			case 'table_of_contents':
				notionBlock.content = '<!-- Table of Contents -->';
				break;
			case 'breadcrumb':
				notionBlock.content = '';
				break;
			case 'column_list':
				// Children (columns) are handled by has_children logic
				notionBlock.content = '';
				break;
			case 'column':
				// Children are handled by has_children logic
				notionBlock.content = '';
				break;
			case 'image':
				notionBlock.content = await this.handleImageBlock(block);
				break;
			case 'file':
				notionBlock.content = await this.handleFileBlock(block);
				break;
			case 'video': {
				const videoUrl = block.video.type === 'external' ? block.video.external.url : block.video.file.url;
				notionBlock.content = `[Video](${videoUrl})`;
				break;
			}
			case 'pdf': {
				const pdfUrl = block.pdf.type === 'external' ? block.pdf.external.url : block.pdf.file.url;
				notionBlock.content = `[PDF](${pdfUrl})`;
				break;
			}
			case 'bookmark':
				notionBlock.content = `[Bookmark](${block.bookmark.url})`;
				break;
			case 'embed':
				notionBlock.content = `[Embed](${block.embed.url})`;
				break;
			case 'link_preview':
				notionBlock.content = `[Link](${block.link_preview.url})`;
				break;
			case 'equation':
				notionBlock.content = `$$${block.equation.expression}$$`;
				break;
			case 'table':
				// Table rows are child blocks, handled by has_children
				notionBlock.content = '';
				break;
			case 'table_row': {
				const cells = block.table_row.cells.map((cell: any[]) =>
					cell.map((t: any) => t.plain_text).join('')
				);
				notionBlock.content = `| ${cells.join(' | ')} |`;
				break;
			}
			case 'synced_block':
				// Children are handled by has_children logic
				notionBlock.content = '';
				break;
			case 'child_page':
				notionBlock.content = `**${block.child_page.title}**`;
				break;
			case 'child_database':
				notionBlock.content = `**${block.child_database.title}**`;
				break;
			case 'link_to_page':
				notionBlock.content = `<!-- Link to page: ${block.link_to_page?.page_id || block.link_to_page?.database_id || ''} -->`;
				break;
			case 'audio': {
				const audioUrl = block.audio.type === 'external' ? block.audio.external.url : block.audio.file.url;
				notionBlock.content = `[Audio](${audioUrl})`;
				break;
			}
			case 'template':
				notionBlock.content = this.extractRichText(block.template.rich_text);
				break;
			default:
				notionBlock.content = `<!-- Unsupported block type: ${block.type} -->`;
		}

		// Handle child blocks if they exist
		if (block.has_children) {
			try {
				notionBlock.children = await this.getPageBlocks(block.id);
			} catch (error) {
				console.warn(`Failed to get child blocks for ${block.id}:`, error);
				notionBlock.children = [];
			}
		}

		return notionBlock;
	}

	extractRichText(richText: any[]): string {
		return richText.map(text => {
			let content = text.plain_text;

			if (text.annotations.bold) content = `**${content}**`;
			if (text.annotations.italic) content = `*${content}*`;
			if (text.annotations.code) content = `\`${content}\``;
			if (text.annotations.strikethrough) content = `~~${content}~~`;

			if (text.href) content = `[${content}](${text.href})`;

			return content;
		}).join('');
	}

	async handleImageBlock(block: any): Promise<string> {
		try {
			const imageData = block.image;
			let imageUrl: string;
			let caption = '';

			// Extract image URL based on type
			if (imageData.type === 'external') {
				imageUrl = imageData.external.url;
			} else if (imageData.type === 'file') {
				imageUrl = imageData.file.url;
			} else {
				return `<!-- Unsupported image type: ${imageData.type} -->`;
			}

			// Extract caption if available
			if (imageData.caption && imageData.caption.length > 0) {
				caption = this.extractRichText(imageData.caption);
			}

			// Download and save the image
			const localImagePath = await this.downloadAndSaveImage(imageUrl, caption);

			if (localImagePath) {
				// Return markdown image syntax
				const altText = caption || 'Image';
				return `![${altText}](${localImagePath})`;
			} else {
				// Fallback to external URL if download fails
				const altText = caption || 'Image';
				return `![${altText}](${imageUrl})`;
			}
		} catch (error) {
			console.error('Error handling image block:', error);
			return `<!-- Failed to process image -->`;
		}
	}

	async handleFileBlock(block: any): Promise<string> {
		try {
			const fileData = block.file;
			let fileUrl: string;
			let filename = 'file';

			// Extract file URL based on type
			if (fileData.type === 'external') {
				fileUrl = fileData.external.url;
			} else if (fileData.type === 'file') {
				fileUrl = fileData.file.url;
			} else {
				return `<!-- Unsupported file type: ${fileData.type} -->`;
			}

			// Extract filename from caption or URL
			if (fileData.caption && fileData.caption.length > 0) {
				filename = this.extractRichText(fileData.caption);
			} else {
				// Try to extract filename from URL
				const urlParts = fileUrl.split('/');
				const lastPart = urlParts[urlParts.length - 1];
				if (lastPart && lastPart.includes('.')) {
					filename = lastPart.split('?')[0]; // Remove query parameters
				}
			}

			// For images in file blocks, download them
			if (this.isImageFile(fileUrl)) {
				const localImagePath = await this.downloadAndSaveImage(fileUrl, filename);
				if (localImagePath) {
					return `![${filename}](${localImagePath})`;
				}
			}

			// For other files, just create a link
			return `[${filename}](${fileUrl})`;
		} catch (error) {
			console.error('Error handling file block:', error);
			return `<!-- Failed to process file -->`;
		}
	}

	isImageFile(url: string): boolean {
		const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.svg', '.webp'];
		const urlLower = url.toLowerCase();
		return imageExtensions.some(ext => urlLower.includes(ext));
	}

	async downloadAndSaveImage(imageUrl: string, originalName: string): Promise<string | null> {
		try {
			// Check if image already exists in sync records
			const existingImage = this.settings.syncedImages[imageUrl];
			if (existingImage) {
				// Check if the file still exists in the vault
				const existingFile = this.app.vault.getAbstractFileByPath(existingImage.path);
				if (existingFile) {
					console.log(`[${this.elapsed()}] Image already exists: ${existingImage.path}`);
					return existingImage.path;
				} else {
					// File was deleted, remove from sync records
					delete this.settings.syncedImages[imageUrl];
				}
			}

			// Generate a unique filename
			const timestamp = Date.now();
			const fileExtension = this.getFileExtension(imageUrl);
			const safeName = this.sanitizeFileName(originalName || 'image');
			const filename = `${safeName}_${timestamp}${fileExtension}`;

			// Determine the full path for the image (independent of root folder)
			const imageFolderPath = this.settings.imageFolderPath.trim();
			const fullPath = imageFolderPath ? `${imageFolderPath}/${filename}` : filename;

			// Create the image folder if it doesn't exist
			if (imageFolderPath) {
				await this.ensureFolder(imageFolderPath);
			}

			// Download the image
			const response = await requestUrl({
				url: imageUrl,
				method: 'GET'
			});

			if (response.arrayBuffer) {
				// Save the image to the vault
				const imageFile = await this.app.vault.createBinary(fullPath, response.arrayBuffer);

				// Store in sync records
				const imageHash = await this.generateImageHash(response.arrayBuffer);
				this.settings.syncedImages[imageUrl] = {
					path: fullPath,
					notionUrl: imageUrl,
					hash: imageHash
				};
				await this.saveSettings();

				console.log(`[${this.elapsed()}] Downloaded image: ${fullPath}`);
				return fullPath;
			}
		} catch (error) {
			console.error(`Failed to download image from ${imageUrl}:`, error);
		}

		return null;
	}

	getFileExtension(url: string): string {
		const urlWithoutQuery = url.split('?')[0];
		const match = urlWithoutQuery.match(/\.([a-zA-Z0-9]+)$/);
		if (match) {
			return `.${match[1]}`;
		}
		// Default to .png if no extension found
		return '.png';
	}

	async generateImageHash(arrayBuffer: ArrayBuffer): Promise<string> {
		// Simple hash based on file size and first few bytes
		const bytes = new Uint8Array(arrayBuffer);
		let hash = arrayBuffer.byteLength.toString();

		// Add first 10 bytes to hash if available
		for (let i = 0; i < Math.min(10, bytes.length); i++) {
			hash += bytes[i].toString(16);
		}

		return hash;
	}

	convertBlocksToMarkdown(blocks: NotionBlock[]): string {
		return blocks.map(block => {
			let content = block.content;
			if (block.children && block.children.length > 0) {
				const childContent = this.convertBlocksToMarkdown(block.children);
				content += '\n' + childContent.split('\n').map(line => '  ' + line).join('\n');
			}
			return content;
		}).join('\n\n');
	}

	sanitizeFileName(name: string): string {
		return name.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
	}

	buildFullPath(relativePath: string): string {
		const rootPath = this.settings.rootFolderPath.trim();
		if (rootPath) {
			const fullPath = `${rootPath}/${relativePath}`;
			// console.log(`BuildFullPath: root="${rootPath}", relative="${relativePath}", full="${fullPath}"`);
			return fullPath;
		}
		// console.log(`BuildFullPath: no root, using relative="${relativePath}"`);
		return relativePath;
	}

	async ensureFolder(folderPath: string) {
		const folder = this.app.vault.getAbstractFileByPath(folderPath);
		if (!folder) {
			await this.app.vault.createFolder(folderPath);
		}
	}

	isPageFiltered(pageId: string): boolean {
		// Normalize both the page ID and filtered IDs by removing hyphens for comparison
		const normalizedPageId = pageId.replace(/-/g, '');
		return this.settings.filteredPageIds.some(filteredId => {
			const normalizedFilteredId = filteredId.replace(/-/g, '');
			return normalizedPageId === normalizedFilteredId;
		});
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class NotionSyncModal extends Modal {
	plugin: ObsidiantionPlugin;

	constructor(app: App, plugin: ObsidiantionPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.setText('Notion Sync Status');

		// Add sync status information
		const statusDiv = contentEl.createDiv();
		const lastSync = this.plugin.settings.lastSyncTime;
		if (lastSync > 0) {
			statusDiv.setText(`Last sync: ${new Date(lastSync).toLocaleString()}`);
		} else {
			statusDiv.setText('Never synced');
		}

		// Add manual sync button
		const syncButton = contentEl.createEl('button', { text: 'Sync Now' });
		syncButton.addEventListener('click', async () => {
			await this.plugin.syncAllPages();
			this.close();
		});
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

class NotionSyncSettingTab extends PluginSettingTab {
	plugin: ObsidiantionPlugin;

	constructor(app: App, plugin: ObsidiantionPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl('h2', { text: 'Obsidiantion Settings' });

		new Setting(containerEl)
			.setName('Notion Secret Key')
			.setDesc('Enter your Notion integration secret key')
			.addText(text => text
				.setPlaceholder('secret_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
				.setValue(this.plugin.settings.notionSecret)
				.onChange(async (value) => {
					this.plugin.settings.notionSecret = value;
					await this.plugin.saveSettings();
					if (value) {
						new Notice('Notion secret key updated!');
					}
				}));

		new Setting(containerEl)
			.setName('Auto Sync Interval')
			.setDesc('Automatic sync interval in minutes (0 to disable)')
			.addSlider(slider => slider
				.setLimits(0, 120, 5)
				.setValue(this.plugin.settings.syncInterval)
				.setDynamicTooltip()
				.onChange(async (value) => {
					this.plugin.settings.syncInterval = value;
					await this.plugin.saveSettings();
					this.plugin.stopAutoSync();
					this.plugin.startAutoSync();
				}));

		new Setting(containerEl)
			.setName('Auto Delete Missing Pages')
			.setDesc('Automatically delete files in Obsidian when corresponding Notion pages are deleted')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoDeleteMissingPages)
				.onChange(async (value) => {
					this.plugin.settings.autoDeleteMissingPages = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Root Folder Path')
			.setDesc('Root folder for all synced content (leave empty for vault root)')
			.addText(text => text
				.setPlaceholder('Notion')
				.setValue(this.plugin.settings.rootFolderPath)
				.onChange(async (value) => {
					this.plugin.settings.rootFolderPath = value.trim();
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Image Folder Path')
			.setDesc('Folder path for storing downloaded images (independent of root folder, leave empty for vault root)')
			.addText(text => text
				.setPlaceholder('attachments')
				.setValue(this.plugin.settings.imageFolderPath)
				.onChange(async (value) => {
					this.plugin.settings.imageFolderPath = value.trim();
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Filtered Page IDs')
			.setDesc('Comma-separated list of Notion page/database IDs to exclude from sync')
			.addTextArea(text => text
				.setPlaceholder('page-id-1, database-id-2, page-id-3')
				.setValue(this.plugin.settings.filteredPageIds.join(', '))
				.onChange(async (value) => {
					// Parse the comma-separated list and clean up whitespace
					const pageIds = value.split(',').map(id => id.trim()).filter(id => id.length > 0);
					this.plugin.settings.filteredPageIds = pageIds;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Sync Period (days)')
			.setDesc('Period for incremental sync - only pages updated within this number of days will be synced')
			.addText(text => text
				.setPlaceholder('7')
				.setValue(String(this.plugin.settings.syncPeriodDays))
				.onChange(async (value) => {
					const num = parseInt(value, 10);
					if (!isNaN(num) && num > 0) {
						this.plugin.settings.syncPeriodDays = num;
						await this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('Manual Sync')
			.setDesc('Sync pages updated within the configured period')
			.addButton(button => button
				.setButtonText('Sync Now')
				.setCta()
				.onClick(async () => {
					if (!this.plugin.settings.notionSecret) {
						new Notice('Please configure Notion secret key first!');
						return;
					}
					await this.plugin.syncAllPages('incremental');
				}));

		new Setting(containerEl)
			.setName('Manual Initial Sync')
			.setDesc('Full sync - check all Notion pages (slow)')
			.addButton(button => button
				.setButtonText('Initial Sync')
				.onClick(async () => {
					if (!this.plugin.settings.notionSecret) {
						new Notice('Please configure Notion secret key first!');
						return;
					}
					await this.plugin.syncAllPages('initial');
				}));

		// Show sync status
		const statusEl = containerEl.createDiv();
		const lastSync = this.plugin.settings.lastSyncTime;
		if (lastSync > 0) {
			statusEl.setText(`Last sync: ${new Date(lastSync).toLocaleString()}`);
		} else {
			statusEl.setText('Never synced');
		}

		// Show synced pages count
		const syncedCount = Object.keys(this.plugin.settings.syncedPages).length;
		const countEl = containerEl.createDiv();
		countEl.setText(`Synced pages: ${syncedCount}`);

		// Show filtered pages count
		const filteredCount = this.plugin.settings.filteredPageIds.length;
		const filteredEl = containerEl.createDiv();
		filteredEl.setText(`Filtered pages: ${filteredCount}`);
	}
}
